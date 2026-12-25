//! Fulfillment rechecks each selected record and owns progress, shortages and next actions.
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Deserialize;
use serde_json::json;

use crate::{
    api::{ApiError, Method, segment},
    app::{FULFILLMENT_MANAGE, SUPPORT_MANAGE, SUPPORT_VIEW, Shared, read_failed},
    auth::{Shipper, Viewer},
    text::Pilot,
    views::{Layout, PickNotice, PickPage},
};

const ROOT: &str = "/api/marketplace/account/sales/channel-picks";

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct PickInput {
    pub revision: Option<String>,
    /// The page told the picker that these orders leave another saved list.
    pub replace: Option<String>,
    pub order: Vec<String>,
    pub row: Vec<String>,
    pub picked: Vec<String>,
    pub missing: Vec<String>,
    pub label: Vec<String>,
    pub retry: Option<u8>,
    /// The search as typed. It filters the rows only once the picker asks for it (`apply`).
    pub query: String,
    pub view: String,
    /// How the rows are sorted within each location: `set` (and number) or `name`. Fulfillment
    /// remembers the last one this person asked for.
    pub sort: String,
    /// The search, view and sort the rows were last drawn with. A save or a page turn keeps them, so
    /// a search typed but not yet asked for does not change the rows while the picker counts.
    pub applied_query: String,
    pub applied_view: String,
    pub applied_sort: String,
    /// Set by a page that posts the search and view its rows were drawn with.
    pub applied: Option<String>,
    /// Sent by Update list: draw the rows with the typed search and the chosen view.
    pub apply: Option<String>,
    /// `all` draws the print layout: every row, with no fields to post.
    pub detail: String,
    pub more: Option<String>,
    /// The first row of the page of rows shown.
    pub start: Option<usize>,
    /// The first row of the page asked for (Previous or Next items).
    pub turn: Option<usize>,
}

impl PickInput {
    /// The search the rows are filtered by.
    pub fn shown_query(&self) -> &str {
        if self.keeps_applied() { &self.applied_query } else { &self.query }
    }

    /// The view the rows are drawn in.
    pub fn shown_view(&self) -> &str {
        if self.keeps_applied() { &self.applied_view } else { &self.view }
    }

    /// The sort Update list or Print asks for. It is sent even when the rows already had it, as this
    /// person may have chosen another in a different tab since.
    pub fn asked_sort(&self) -> Option<&str> {
        let asked = self.apply.is_some() || self.detail == "all";
        Some(self.sort.as_str()).filter(|sort| asked && matches!(*sort, "set" | "name"))
    }

    /// Whether it asks for another sort than the rows had.
    pub fn changes_sort(&self) -> bool {
        self.asked_sort().is_some_and(|sort| sort != self.applied_sort)
    }

    /// The sort the page's control shows: one chosen but not asked for yet, or else the list's own.
    pub fn chosen_sort<'a>(&'a self, list: &'a List) -> &'a str {
        if self.asked_sort().is_none() && self.sort != self.applied_sort { &self.sort } else { &list.sort }
    }

    fn keeps_applied(&self) -> bool {
        self.apply.is_none() && self.applied.is_some()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    #[serde(default)]
    pub resume: Vec<Saved>,
    #[serde(default)]
    pub needs_owner: bool,
    pub blocked_count: u64,
    pub order_count: u64,
    pub quantity: u64,
    pub items: Vec<Order>,
    pub blocked: Vec<Block>,
    pub next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Saved {
    pub record_ids: Vec<String>,
    pub references: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub record_id: String,
    pub external_order_reference: String,
    pub quantity: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    #[serde(default)]
    pub contact_support: bool,
    pub external_order_reference: String,
    pub item_title: Option<String>,
    pub reason: String,
    pub next_action: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub revision: String,
    /// Counting here takes some of these orders from another saved list.
    #[serde(default)]
    pub replaces_saved: bool,
    #[serde(skip)]
    pub can_update: bool,
    /// Why the latest counts replaced the ones this browser sent: a 409, after which the page
    /// does not save on its own until the picker changes a count again.
    #[serde(skip)]
    pub notice: Option<String>,
    /// The save was refused for the state it was made against (409).
    #[serde(skip)]
    pub conflict: bool,
    pub remaining_quantity: u64,
    pub status: String,
    pub blocked_count: u64,
    pub order_count: u64,
    pub package_count: u64,
    pub quantity: u64,
    pub picked_quantity: u64,
    pub shortage_quantity: u64,
    pub next_action: String,
    /// How the rows are sorted within each location. Blank when the API cannot sort them.
    #[serde(default)]
    pub sort: String,
    pub rows: Vec<Row>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    #[serde(default)]
    pub order_references: Vec<String>,
    pub row_id: String,
    pub location_code: String,
    pub bin: String,
    pub item_title: String,
    #[serde(default)]
    pub set_name: Option<String>,
    #[serde(default)]
    pub number: Option<String>,
    /// The card is not linked to any stock here, so its words come from its channel listing.
    #[serde(default)]
    pub unlinked: bool,
    pub image_url: Option<String>,
    pub sku: String,
    pub condition: String,
    pub printing: Option<String>,
    pub language: Option<String>,
    pub blocker: Option<Shortage>,
    pub quantity: u64,
    pub picked_quantity: u64,
    pub shortage_quantity: u64,
    pub refused_quantity: u64,
    pub shortage: Option<Shortage>,
    #[serde(default)]
    pub allocations: Vec<Allocation>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Shortage {
    pub reason: String,
    pub next_action: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Allocation {
    pub package_number: u64,
    pub external_order_reference: String,
    pub quantity: u64,
}

pub enum Screen {
    Preparing { delay: u64, attempt: u8 },
    Ready(Ready, bool),
    List(List),
    Unavailable(String),
    Refused(String),
}

pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    ready(&req, &viewer, &config, &headers, &PickInput::default()).await
}

async fn ready(req: &Req, viewer: &Viewer, config: &Shared, headers: &HeaderMap, input: &PickInput) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let path = match &input.more {
        Some(cursor) => format!("{ROOT}/ready?cursor={}", segment(cursor)),
        None => format!("{ROOT}/ready"),
    };
    let t: Pilot = req.t();
    let response = caller.request(Method::GET, &path, "fulfillment").send().await;
    let response = match response {
        Ok(response) => response,
        Err(error) => return read_failed(req, Some(viewer), error.into(), None),
    };
    if response.status().is_success() {
        return match response.json().await {
            Ok(page) => {
                show(req, viewer, input, &Screen::Ready(page, viewer.actor.can(SUPPORT_VIEW) && viewer.actor.can(SUPPORT_MANAGE)))
            }
            Err(error) => read_failed(req, Some(viewer), error.into(), None),
        };
    }
    let status = response.status();
    let delay = response
        .headers()
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(3);
    let body: serde_json::Value = response.json().await.unwrap_or_default();
    let code = body["error"]["code"].as_str();
    let attempt = input.retry.unwrap_or_default();
    let screen = match code {
        Some("pick_summary_catching_up") if attempt < 5 && (1..=60).contains(&delay) => {
            Screen::Preparing { delay, attempt: attempt + 1 }
        }
        Some("pick_summary_catching_up") => Screen::Unavailable(t.picks_slow().to_owned()),
        _ if status == StatusCode::CONFLICT => {
            Screen::Unavailable(t.picks_stale(body["error"]["message"].as_str().unwrap_or_default()).to_string())
        }
        _ => {
            return read_failed(
                req,
                Some(viewer),
                ApiError::Status { status, code: code.map(str::to_owned), message: String::new() },
                None,
            );
        }
    };
    show(req, viewer, input, &screen)
}

fn show(req: &Req, viewer: &Viewer, input: &PickInput, screen: &Screen) -> HtmlResult {
    let t: Pilot = req.t();
    // A 409 draws the latest list, and the runtime then drops a save queued behind the refused one,
    // which would otherwise overwrite counts the picker has not seen.
    let status = match screen {
        Screen::Refused(_) => StatusCode::UNPROCESSABLE_ENTITY,
        Screen::List(list) if list.conflict => StatusCode::CONFLICT,
        _ => StatusCode::OK,
    };
    if let Some(script) = req.action() {
        if let Screen::Refused(message) = screen {
            return script.patch_with_status(status, html! { <PickNotice message={message} /> });
        }
        return script.patch_with_status(status, html! { <PickPage t={t} input={input} screen={screen} /> });
    }
    req.page_with_status(
        status,
        html! {
            <Layout req={req} viewer={Some(viewer)} title={t.picks_title()} head="">
                <PickPage t={t} input={input} screen={screen} />
            </Layout>
        },
    )
}

fn counts(input: &PickInput) -> Option<Vec<serde_json::Value>> {
    if input.row.len() != input.picked.len() || input.row.len() != input.missing.len() {
        return None;
    }
    input
        .row
        .iter()
        .zip(&input.picked)
        .zip(&input.missing)
        .map(|((id, picked), missing)| {
            let picked = picked.parse::<u64>().ok()?;
            let missing = missing.parse::<u64>().ok()?;
            Some(json!({"rowId":id,"pickedQuantity":picked,"shortageQuantity":missing}))
        })
        .collect()
}

pub(crate) async fn preview(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<PickInput>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let refused = |message: &str| show(&req, &viewer, &input, &Screen::Refused(message.to_owned()));
    if input.order.len() > 100 {
        return refused(t.picks_selection_limit());
    }
    if input.more.is_some() || input.retry.is_some() {
        return ready(&req, &viewer, &config, &headers, &input).await;
    }
    if input.order.is_empty() {
        return refused(t.picks_select());
    }
    let Some(counts) = counts(&input) else {
        return refused(t.picks_check());
    };
    let can_update = viewer.actor.can(FULFILLMENT_MANAGE);
    let mut body = selection(&input);
    if let Some(revision) = &input.revision {
        if !can_update {
            return refused(t.picks_read_only());
        }
        body["revision"] = json!(revision);
        body["counts"] = json!(counts);
        if input.replace.is_some() {
            body["replace"] = json!(true);
        }
    } else if can_update && !counts.is_empty() {
        return refused(t.picks_changed());
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    let request = caller.request(Method::POST, &format!("{ROOT}/session"), "fulfillment").json(&body);
    let Ok(response) = request.send().await else {
        tracing::warn!("Seller pick preview request failed");
        return refused(t.picks_temporarily_unavailable());
    };
    let status = response.status();
    if status.is_success() {
        return match response.json::<List>().await {
            Ok(mut list) => {
                list.can_update = can_update;
                show(&req, &viewer, &input, &Screen::List(list))
            }
            Err(_) => {
                tracing::warn!("Seller pick preview response was unreadable");
                refused(t.picks_temporarily_unavailable())
            }
        };
    }
    if matches!(status.as_u16(), 400 | 409 | 422) {
        let body: serde_json::Value = response.json().await.unwrap_or_default();
        let error = &body["error"];
        // Another device saved first, an item changed, or these orders joined another saved list:
        // show the latest counts, so the next change starts from them.
        let notice = match error["code"].as_str() {
            Some("progress_changed") => Some(Some(t.picks_changed_elsewhere())),
            Some("rows_changed") => Some(Some(t.picks_rows_changed())),
            Some("selection_in_use") => Some(None),
            _ => None,
        };
        if let Some(notice) = notice
            && let Some(mut list) = latest(&caller, &input).await
        {
            list.can_update = can_update;
            list.conflict = true;
            list.notice = notice.map(str::to_owned);
            return show(&req, &viewer, &input, &Screen::List(list));
        }
        let message = match (error["message"].as_str(), error["nextAction"].as_str()) {
            (Some(reason), Some(action)) => t.picks_recovery(crate::text::pilot::PicksRecovery { reason, action }).to_string(),
            (Some(text), _) | (_, Some(text)) => text.to_owned(),
            _ => String::new(),
        };
        return refused(if message.is_empty() { t.picks_check() } else { &message });
    }
    if status.is_server_error() {
        tracing::warn!(%status,"Seller pick preview unavailable");
        return refused(t.picks_temporarily_unavailable());
    }
    read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None)
}

/// The selected orders, and the sort asked for them.
fn selection(input: &PickInput) -> serde_json::Value {
    let mut body = json!({"recordIds":input.order});
    if let Some(sort) = input.asked_sort() {
        body["sort"] = json!(sort);
    }
    body
}

/// The saved counts for the selected orders, read without changing them.
async fn latest(caller: &crate::api::Caller<'_>, input: &PickInput) -> Option<List> {
    let body = selection(input);
    let response = caller.request(Method::POST, &format!("{ROOT}/session"), "fulfillment").json(&body).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.json().await.ok()
}
