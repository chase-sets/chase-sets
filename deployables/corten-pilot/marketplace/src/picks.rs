//! A pick session is a read-only preview. The form carries the current counts; Fulfillment
//! rechecks all selected records and owns eligibility, grouping, shortages and next actions.
use corten::{http::HeaderMap, prelude::*};
use serde::Deserialize;
use serde_json::json;

use crate::{
    api::{ApiError, Method, segment},
    app::{Shared, read_failed},
    auth::{Shipper, Viewer},
    text::Pilot,
    views::{Layout, PickPage},
};

const ROOT: &str = "/api/marketplace/account/sales/channel-picks";

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct PickInput {
    pub order: Vec<String>,
    pub row: Vec<String>,
    pub picked: Vec<String>,
    pub missing: Vec<String>,
    pub query: String,
    pub view: String,
    pub detail: String,
    pub more: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    pub blocked_count: u64,
    pub order_count: u64,
    pub quantity: u64,
    pub items: Vec<Order>,
    pub blocked: Vec<Block>,
    pub next_cursor: Option<String>,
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
    pub external_order_reference: String,
    pub item_title: Option<String>,
    pub reason: String,
    pub next_action: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub blocked_count: u64,
    pub order_count: u64,
    pub package_count: u64,
    pub quantity: u64,
    pub picked_quantity: u64,
    pub shortage_quantity: u64,
    pub next_action: String,
    pub rows: Vec<Row>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub row_id: String,
    pub location_code: String,
    pub bin: String,
    pub item_title: String,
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
    Preparing,
    Ready(Ready),
    List(List),
    Unavailable(String),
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
    match caller.read(&path, "fulfillment").await {
        Ok(page) => show(req, viewer, input, &Screen::Ready(page)),
        Err(error) if error.code() == Some("pick_summary_catching_up") => show(req, viewer, input, &Screen::Preparing),
        Err(error) if error.code() == Some("pick_summary_unavailable") => {
            let t: Pilot = req.t();
            show(req, viewer, input, &Screen::Unavailable(t.picks_unavailable().to_owned()))
        }
        Err(error @ ApiError::Status { status, .. }) if status.as_u16() == 409 => {
            let t: Pilot = req.t();
            show(req, viewer, input, &Screen::Unavailable(error.refusal().unwrap_or(t.picks_refresh()).to_owned()))
        }
        Err(error) => read_failed(req, Some(viewer), error, None),
    }
}

fn show(req: &Req, viewer: &Viewer, input: &PickInput, screen: &Screen) -> HtmlResult {
    let t: Pilot = req.t();
    if let Some(script) = req.action() {
        return script.patch(html! { <PickPage t={t} input={input} screen={screen} /> });
    }
    req.page(html! {
        <Layout req={req} viewer={Some(viewer)} title={t.picks_title()} head="">
            <PickPage t={t} input={input} screen={screen} />
        </Layout>
    })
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
    if input.more.is_some() {
        return ready(&req, &viewer, &config, &headers, &input).await;
    }
    let t: Pilot = req.t();
    let unavailable = |message: &str| show(&req, &viewer, &input, &Screen::Unavailable(message.to_owned()));
    if input.order.is_empty() {
        return unavailable(t.picks_select());
    }
    let Some(counts) = counts(&input) else {
        return unavailable(t.picks_check());
    };
    let mut body = json!({"recordIds":input.order,"counts":counts});
    if !input.detail.is_empty() {
        body["detail"] = json!(input.detail);
    }
    let caller = config.platform.caller(&headers, config.proto, None);
    let request = caller.request(Method::POST, &format!("{ROOT}/preview"), "fulfillment").json(&body);
    match caller.write(request).await {
        Ok((list, _)) => show(&req, &viewer, &input, &Screen::List(list)),
        Err(error @ ApiError::Status { status, .. }) if matches!(status.as_u16(), 400 | 409) => {
            unavailable(error.refusal().unwrap_or(t.picks_check()))
        }
        Err(error) => read_failed(&req, Some(&viewer), error, None),
    }
}
