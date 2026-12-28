//! Support > Reported Content (admin-web's `/support/reported-content`, Platform Operations'
//! `ReportedContentAdminListPage` and `ReportedContentAdminDetailPage`): the moderation queue with
//! its counts and its status and target filters, and a reported target's page with its reports and
//! the moderation actions its target type has. Read from and written to `/api/experience/reported-content`
//! as the signed-in staff member; every route needs `reported-content.view`, as the API's do.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /support/reported-content?status&targetType` | the counts and the queue (100 at most, as admin-web reads it) |
//! | `GET /support/reported-content/{targetType}/{targetId}?afterWrite` | a target's page |
//! | `POST /support/reported-content/{targetType}/{targetId}` | a moderation action (`action`, `note`) or `action=acknowledge`, then the page |
//!
//! Each page gives its form one action id, which the API records the action under once: the page
//! drawn after an action got no answer keeps it, so sending the action again cannot save it twice.
//!
//! The form also says which action was the latest its page showed (`seen`). The API refuses an
//! action from a page that had not shown the latest one, and the page drawn then says who chose what
//! and when, and keeps the note.
//!
//! Which actions a target type has is the published contract table
//! (`platformOperationsReportedContentActionsByTargetType`, exported to
//! `reported-content-actions.json`); the API checks it again, and that a note is there when the
//! action needs one. `acknowledge` is not a moderation action: it records that the target's open
//! response was seen (`/acknowledge`), and the page offers it while the response is open and not
//! acknowledged, as admin-web does.
//!
//! Support > Risk Alerts ([`risk`]) is its own area with the same permission and this area's
//! stylesheet.
use std::{collections::BTreeMap, sync::LazyLock};

use corten::{
    http::{HeaderMap, StatusCode},
    i18n::parse_timestamp,
    prelude::*,
};
use platform::receipt::Receipt;
use reqwest::RequestBuilder;
use serde::{Deserialize, Serialize};
use serde_json::json;

pub mod risk;
pub mod views;

use crate::{
    api::{ApiError, Caller as ApiCaller, Method, segment},
    app::{Shared, read_failed, sign_in},
    auth::{ReportedContentView, Staff, Viewer},
    catalog::form::new_id,
    text::Ops,
};

const CONTEXT: &str = "platform-operations";
const BASE: &str = "/api/experience/reported-content";
/// The prefix of a moderation action's id (`ReportedContentActionId`).
const ACTION_ID: &str = "rca";

/// The queue's routes. admin-web challenges the section's page for its nav entry's permission.
#[corten::routes(state = crate::app::Shared, area = crate::reported::url::Reported, caller = crate::auth::Staff<crate::auth::ReportedContentView>)]
pub mod url {
    use corten::{Fields, Route};

    /// The queue, filtered.
    #[derive(Clone, Debug, Default)]
    #[route("/support/reported-content", get = list)]
    pub struct Reported {
        #[route(query)]
        pub filters: Filters,
    }

    /// The queue's filters, as admin-web names them.
    #[derive(Clone, Debug, Default, Fields, Route)]
    #[serde(rename_all = "camelCase")]
    #[route(query)]
    pub struct Filters {
        pub status: Option<String>,
        pub target_type: Option<String>,
    }

    /// A reported target's page, after the action whose receipt the address carries; a `POST` is
    /// a moderation action.
    #[route("/support/reported-content/{target_type}/{target_id}", get = item, post = act)]
    pub struct Item<'a> {
        pub target_type: &'a str,
        pub target_id: &'a str,
        #[serde(rename = "afterWrite")]
        pub after_write: Option<String>,
    }
}

/// The area: its routes and its stylesheet.
pub fn area(area: Area<url::Reported>, shared: Shared) -> Area<url::Reported> {
    url::area(area, shared).components(views::COMPONENTS)
}

/// The statuses the queue filters by, in admin-web's order.
pub const STATUSES: [&str; 11] = [
    "needs-review",
    "auto-unlisted",
    "dismissed",
    "seller-contact-requested",
    "manually-unlisted",
    "suspension-escalated",
    "review-withdrawn",
    "review-feedback-redacted",
    "review-reply-withdrawn",
    "account-contact-requested",
    "profile-display-name-redacted",
];

/// The target types, in admin-web's order.
pub const TARGET_TYPES: [&str; 3] = ["listing", "review", "account-profile"];

/// The action that acknowledges a target's open response (its own endpoint, not a moderation action).
pub const ACKNOWLEDGE: &str = "acknowledge";

impl QueueItem {
    /// Whether the page offers Acknowledge: the response is open and not acknowledged yet.
    pub fn acknowledgeable(&self) -> bool {
        self.response_open && self.acknowledged_at.is_none()
    }
}

/// The pilot's page for an admin-web path, when it is the queue's or a target's (the attention
/// queue's Open).
pub fn serves(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/support/reported-content")?;
    if rest.is_empty() || rest.starts_with('?') {
        return Some(path.to_owned());
    }
    let mut parts = rest.strip_prefix('/')?.split('/');
    let whole = |part: Option<&str>| part.is_some_and(|p| !p.is_empty() && !p.contains(['?', '#']));
    (whole(parts.next()) && whole(parts.next()) && parts.next().is_none()).then(|| path.to_owned())
}

/// Each target type's moderation actions (the contract table, from scripts/export.mjs).
pub fn actions(target_type: &str) -> &'static [String] {
    static TABLE: LazyLock<BTreeMap<String, Vec<String>>> = LazyLock::new(|| {
        serde_json::from_str(include_str!("../../reported-content-actions.json"))
            .expect("reported-content-actions.json is the export's output")
    });
    TABLE.get(target_type).map_or(&[], Vec::as_slice)
}

/// A reason and how many reports gave it.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Reason {
    pub reason: String,
    pub count: u64,
}

/// A report as an operator sees it (`ReportedContentReportSummary`: never who sent it).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub report_id: String,
    pub reporter_kind: String,
    pub reason: String,
    #[serde(default)]
    pub details: Option<String>,
    pub submitted_at: String,
}

/// A queued target (`ReportedContentQueueItem`); a target's page also has its reports
/// (`ReportedContentQueueDetail`). The response fields are the API's: its severity, the policy
/// revision that set its deadlines (or `policy_code` when none could), when the response started
/// and was acknowledged, its two deadlines, who answers for it, and whether it is open and overdue.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct QueueItem {
    #[serde(default)]
    pub severity: String,
    #[serde(default)]
    pub policy_revision: Option<String>,
    #[serde(default)]
    pub policy_code: Option<String>,
    #[serde(default)]
    pub response_started_at: Option<String>,
    #[serde(default)]
    pub acknowledged_at: Option<String>,
    #[serde(default)]
    pub acknowledge_due_at: Option<String>,
    #[serde(default)]
    pub disposition_due_at: Option<String>,
    #[serde(default)]
    pub accountable_role: String,
    #[serde(default)]
    pub response_open: bool,
    #[serde(default)]
    pub overdue: bool,
    pub target_type: String,
    pub target_id: String,
    #[serde(default)]
    pub target_owner_account_id: Option<String>,
    pub status: String,
    pub report_count: u64,
    #[serde(default)]
    pub reasons: Vec<Reason>,
    #[serde(default)]
    pub first_reported_at: Option<String>,
    #[serde(default)]
    pub last_reported_at: Option<String>,
    #[serde(default)]
    pub auto_unlisted_at: Option<String>,
    #[serde(default)]
    pub last_action: Option<String>,
    #[serde(default)]
    pub last_action_at: Option<String>,
    #[serde(default)]
    pub last_action_note: Option<String>,
    #[serde(default)]
    pub last_action_by_user_id: Option<String>,
    #[serde(default)]
    pub reports: Vec<Report>,
    #[serde(default)]
    pub distinct_reporter_count: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Queue {
    pub items: Vec<QueueItem>,
    pub total: u64,
    pub count: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Metrics {
    pub total_count: u64,
    pub needs_review_count: u64,
    pub auto_unlisted_count: u64,
}

/// A filter's value as admin-web reads it: a value it offers, else all (`"all"` included).
fn chosen(value: Option<&str>, known: &[&str]) -> Option<String> {
    value.map(str::trim).filter(|v| known.contains(v)).map(str::to_owned)
}

/// The queue's page: what it shows and what a data client gets.
#[derive(Serialize, ToJson)]
pub struct QueueScreen {
    pub queue: Queue,
    pub metrics: Metrics,
    pub status: Option<String>,
    pub target_type: Option<String>,
}

async fn list(
    req: Req,
    Caller(staff): Caller<Staff<ReportedContentView>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Reported>,
) -> HtmlResult {
    let status = chosen(route.filters.status.as_deref(), &STATUSES);
    let target_type = chosen(route.filters.target_type.as_deref(), &TARGET_TYPES);
    let mut query = String::from("limit=100&offset=0");
    if let Some(status) = &status {
        query.push_str(&format!("&status={}", segment(status)));
    }
    if let Some(target_type) = &target_type {
        query.push_str(&format!("&targetType={}", segment(target_type)));
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    let path = format!("{BASE}?{query}");
    let metrics_path = format!("{BASE}/metrics");
    let (queue, metrics) = tokio::join!(caller.read::<Queue>(&path, CONTEXT), caller.read::<Metrics>(&metrics_path, CONTEXT));
    let screen = match (queue, metrics) {
        (Ok(queue), Ok(metrics)) => QueueScreen { queue, metrics, status, target_type },
        (Err(error), _) | (_, Err(error)) => return read_failed(&req, error, false),
    };
    let t: Ops = req.t();
    let view = html! { <views::ReportedPage t={t} screen={&screen} /> };
    req.screen(
        &screen,
        html! {
            <crate::views::Layout req={&req} viewer={Some(&staff.viewer)} title={t.reported_meta_title()} head="">
                {view}
            </crate::views::Layout>
        },
    )
}

/// An action the page is drawn again for, because it was refused or got no answer, the note it was
/// sent with, and its id while it may have been saved.
#[derive(Default)]
struct Again {
    refusal: Option<String>,
    outdated: Option<Outdated>,
    unconfirmed: Option<String>,
    note: String,
    action_id: Option<String>,
}

/// An action refused because its page had not shown the latest one: the name on its button, and what
/// the page had shown.
struct Outdated {
    action: String,
    seen: String,
}

impl Again {
    /// `action` is the name on its button. A refused action was not saved, so the next one is new.
    fn refused(req: &Req, action: &str, error: &ApiError, form: ActionForm) -> Self {
        let (t, p): (Ops, crate::text::Pilot) = (req.t(), req.t());
        let words = t.reported_action_refused(crate::text::ops::ReportedActionRefused {
            action,
            reason: error.refusal().unwrap_or(p.access_refused()),
        });
        let outdated = (error.code() == Some("action_outdated")).then(|| Outdated { action: action.to_owned(), seen: form.seen });
        Again { refusal: Some(words.to_string()), outdated, note: form.note, ..Again::default() }
    }

    /// The refusal to show beside the latest action: `latest` is its button's name, whose it was and
    /// when. An outdated action's says that, once the page is read with it.
    fn refusal(&mut self, t: Ops, me: &str, latest: Option<(&str, Option<&str>)>, at: Option<&str>) -> Option<String> {
        match (self.outdated.take(), latest) {
            (Some(outdated), Some((latest, by))) if seen(at) != outdated.seen => {
                let words = crate::text::ops::ReportedActionOutdated {
                    action: &outdated.action,
                    person: views::person(t, by, me),
                    latest,
                    timestamp: &views::when(t, at),
                };
                Some(t.reported_action_outdated(words).to_string())
            }
            _ => self.refusal.take(),
        }
    }

    /// No answer says whether the action was saved, so the page does not say that it failed.
    fn unconfirmed(req: &Req, action: &str, error: &ApiError, form: ActionForm) -> Self {
        tracing::warn!("the action got no answer: {error}");
        let t: Ops = req.t();
        Again {
            refusal: None,
            outdated: None,
            unconfirmed: Some(t.reported_action_unconfirmed(action).to_string()),
            note: form.note,
            action_id: Some(form.action_id).filter(|id| !id.is_empty()),
        }
    }
}

/// A target's page: what it shows and what a data client gets.
#[derive(Serialize, ToJson)]
pub struct ItemScreen {
    pub item: QueueItem,
    /// The marketplace page of a listing target, when the marketplace's origin is configured.
    pub marketplace_href: Option<String>,
    /// Which action was refused last, and why.
    pub refusal: Option<String>,
    /// That the last action got no answer, so it may have been saved.
    pub unconfirmed: Option<String>,
    /// The note that action was sent with, to send again.
    pub note: String,
    /// The id of the action this page sends: the last one's while its result is not known.
    pub action_id: String,
    /// Whether the page was read without the action it follows, which is not readable yet.
    pub catching_up: bool,
}

/// marketplace's origin (`CHASE_SETS_MARKETPLACE_ORIGIN`, as admin-web reads it), if set.
pub(crate) fn marketplace_origin() -> Option<&'static str> {
    static ORIGIN: LazyLock<Option<String>> = LazyLock::new(|| {
        std::env::var("CHASE_SETS_MARKETPLACE_ORIGIN")
            .ok()
            .map(|o| o.trim().trim_end_matches('/').to_owned())
            .filter(|o| !o.is_empty())
    });
    ORIGIN.as_deref()
}

async fn read_item(caller: &ApiCaller<'_>, target_type: &str, target_id: &str) -> Result<QueueItem, ApiError> {
    caller.read(&format!("{BASE}/{}/{}", segment(target_type), segment(target_id)), CONTEXT).await
}

async fn item(
    req: Req,
    Caller(staff): Caller<Staff<ReportedContentView>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Item<'_>>,
) -> HtmlResult {
    let receipt = Receipt::from_param(route.after_write.as_deref());
    let target = (route.target_type.as_str(), route.target_id.as_str());
    draw(&req, &staff.viewer, &config, &headers, target, receipt, Again::default(), StatusCode::OK).await
}

#[allow(clippy::too_many_arguments)]
async fn draw(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    (target_type, target_id): (&str, &str),
    receipt: Option<Receipt>,
    mut again: Again,
    status: StatusCode,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
    let mut catching_up = false;
    let item = match read_item(&caller, target_type, target_id).await {
        Ok(item) => item,
        // The action is not readable yet: the page is read without it and says so.
        Err(error) if receipt.is_some() && error.catching_up() => {
            catching_up = true;
            match read_item(&config.platform.caller(headers, config.proto, None), target_type, target_id).await {
                Ok(item) => item,
                Err(error) => return read_failed(req, error, false),
            }
        }
        Err(error) => return read_failed(req, error, receipt.is_some()),
    };
    let marketplace_href = (item.target_type == "listing")
        .then(marketplace_origin)
        .flatten()
        .map(|origin| format!("{origin}/account/listings/{}", segment(&item.target_id)));
    let t: Ops = req.t();
    let me = &viewer.user_id;
    let latest = item.last_action.as_deref().map(|a| (views::action_name(t, a), item.last_action_by_user_id.as_deref()));
    let refusal = again.refusal(t, me, latest, item.last_action_at.as_deref());
    let Again { unconfirmed, note, action_id, .. } = again;
    let action_id = action_id.unwrap_or_else(|| new_id(ACTION_ID));
    let screen = ItemScreen { item, marketplace_href, refusal, unconfirmed, note, action_id, catching_up };
    let title = t
        .reported_detail_meta_title(crate::text::ops::ReportedDetailMetaTitle {
            target_type: &views::target_type(t, &screen.item.target_type),
            target_id: &screen.item.target_id,
        })
        .to_string();
    let view = html! { <views::ItemPage t={t} p={req.t()} me={me} screen={&screen} /> };
    req.screen_with_status(
        status,
        &screen,
        html! {
            <crate::views::Layout req={req} viewer={Some(viewer)} title={&title} head="">
                {view}
            </crate::views::Layout>
        },
    )
}

/// What a page that shows no action says it had shown.
const NO_ACTION: &str = "none";

/// What a page says it had shown: when the latest action was recorded, as it was read.
pub fn seen(last_action_at: Option<&str>) -> &str {
    last_action_at.unwrap_or(NO_ACTION)
}

/// A moderation action: which, the note an action may need, the id its page gave it, and the latest
/// action the page had shown (`seen`).
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ActionForm {
    pub action: String,
    pub note: String,
    pub action_id: String,
    pub seen: String,
}

impl ActionForm {
    /// `request` with the action's id and what its page had shown, or a bad request when the id is not
    /// `prefix` and a ULID or the other is no time. A page drawn before it sent one sends none.
    fn identify(&self, prefix: &str, mut request: RequestBuilder) -> Result<RequestBuilder, corten::Error> {
        let wrong = || corten::Error::status(StatusCode::BAD_REQUEST);
        if !self.action_id.is_empty() {
            let ulid = self.action_id.strip_prefix(prefix).and_then(|id| id.strip_prefix('_'));
            if !ulid.is_some_and(|id| ulid::Ulid::from_string(id).is_ok_and(|ulid| ulid.to_string() == id)) {
                return Err(wrong());
            }
            request = request.header("idempotency-key", &self.action_id);
        }
        if !self.seen.is_empty() {
            if self.seen != NO_ACTION && parse_timestamp(&self.seen).is_none() {
                return Err(wrong());
            }
            request = request.header("if-match", format!("\"{}\"", self.seen));
        }
        Ok(request)
    }
}

async fn act(
    req: Req,
    Caller(staff): Caller<Staff<ReportedContentView>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Item<'_>>,
    Form(form): Form<ActionForm>,
) -> HtmlResult {
    let target = (route.target_type.as_str(), route.target_id.as_str());
    let caller = config.platform.caller(&headers, config.proto, None);
    let at = format!("{BASE}/{}/{}", segment(target.0), segment(target.1));
    let request = if form.action == ACKNOWLEDGE {
        // An acknowledgement has no body and no note, as admin-web sends it.
        caller.request(Method::POST, &format!("{at}/acknowledge"), CONTEXT)
    } else {
        // admin-web refuses an action it does not know (400) before the API sees it.
        if !TARGET_TYPES.iter().any(|t| actions(t).contains(&form.action)) {
            return Err(corten::Error::status(StatusCode::BAD_REQUEST));
        }
        let note = Some(form.note.trim()).filter(|n| !n.is_empty());
        let request = caller.request(Method::POST, &format!("{at}/actions"), CONTEXT);
        form.identify(ACTION_ID, request)?.json(&json!({ "action": form.action, "note": note }))
    };
    match caller.write::<serde_json::Value>(request).await {
        Ok((_, receipt)) => {
            let after_write = receipt.as_ref().map(Receipt::param);
            req.redirect(&url::Item { target_type: target.0, target_id: target.1, after_write })
        }
        Err(error) => {
            let name = views::action_name(req.t(), &form.action);
            let (again, status) = match error.status() {
                Some(StatusCode::UNAUTHORIZED) => return sign_in(&req),
                Some(status) if status.is_client_error() => (Again::refused(&req, name, &error, form), refused_status(status)),
                _ => (Again::unconfirmed(&req, name, &error, form), StatusCode::BAD_GATEWAY),
            };
            draw(&req, &staff.viewer, &config, &headers, target, None, again, status).await
        }
    }
}

/// The page's status for an action the API refused with `status`.
fn refused_status(status: StatusCode) -> StatusCode {
    match status {
        StatusCode::CONFLICT | StatusCode::FORBIDDEN | StatusCode::NOT_FOUND => status,
        _ => StatusCode::UNPROCESSABLE_ENTITY,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pilot_serves_the_queue_and_a_targets_page() {
        assert_eq!(serves("/support/reported-content").as_deref(), Some("/support/reported-content"));
        assert_eq!(
            serves("/support/reported-content?status=needs-review").as_deref(),
            Some("/support/reported-content?status=needs-review")
        );
        assert_eq!(serves("/support/reported-content/listing/lst_1").as_deref(), Some("/support/reported-content/listing/lst_1"));
        assert_eq!(serves("/support/reported-content/listing"), None, "a target needs its id");
        assert_eq!(serves("/support/reported-content/listing/lst_1/actions"), None);
        assert_eq!(serves("/support/reported-content/listing/lst_1?x=1"), None);
        assert_eq!(serves("/support/reported-contentx"), None);
        assert_eq!(serves("/reported-content/listing/lst_1"), None, "only the sectioned path");
    }
}
