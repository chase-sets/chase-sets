//! A label batch's documents (Fulfillment's channel postage `documents`): its bought labels and a
//! packing slip for every package, both in package order. A combined package has one slip that
//! lists each order it holds. Printing reads what was bought and never buys again; this host only
//! renders what the API composed.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/sales/shipments/postage/documents?batch=..&format=..` | the documents, or 404 for a batch the seller cannot see |
//! | `GET /account/sales/shipments/postage/labels?batch=..&size=..&mode=..&part=..` | the batch's bought labels of that size and provider mode among one hundred of its packages (`part`, from 1, absent for the first) as one PDF, or a page saying why not |
use corten::{
    PageOr, Relay,
    http::{Body, HeaderMap, HeaderValue, StatusCode, header},
    prelude::*,
};
use serde::Deserialize;
use serde_json::json;

use crate::{
    api::{ApiError, Method},
    app::{Shared, read_failed, url},
    auth::{Shipper, Viewer},
    packing_slips::Format,
    postage::{ROOT, WAIT, attempt_id, call, unreadable},
    text::{ChannelsMsg, Pilot},
    views::{self, BatchDocumentsPage, Layout},
};

/// An address as a slip prints it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Address {
    pub name: String,
    pub line1: String,
    #[serde(default)]
    pub line2: Option<String>,
    pub city: String,
    pub state: String,
    pub postal_code: String,
    pub country: String,
}

impl Address {
    /// The lines printed under Ship to or Ship from.
    pub fn lines(&self) -> Vec<String> {
        let mut lines = vec![self.name.clone(), self.line1.clone()];
        lines.extend(self.line2.iter().filter(|line| !line.is_empty()).cloned());
        lines.push(format!("{}, {} {}", self.city, self.state, self.postal_code));
        lines.push(self.country.clone());
        lines
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlipLine {
    pub item_title: String,
    pub quantity: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlipOrder {
    pub external_order_reference: String,
    pub lines: Vec<SlipLine>,
    /// Only once the package shipped.
    #[serde(default)]
    pub channel: Option<SlipOrderChannel>,
}

/// How marking a shipped order on its channel stands.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChannelState {
    Sending,
    Sent,
    Refused,
    Reconnect,
    Check,
    Manual,
}

impl ChannelState {
    /// Nothing is left for the seller to do.
    pub fn settled(self) -> bool {
        matches!(self, Self::Sending | Self::Sent)
    }
    pub fn can_retry(self) -> bool {
        matches!(self, Self::Refused | Self::Reconnect)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlipOrderChannel {
    pub record_id: String,
    pub provider_key: String,
    pub state: ChannelState,
}

/// One package's slip, and its label once bought.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slip {
    pub number: u64,
    /// Absent when the channel keeps the buyer's address and did not give it now.
    pub ship_to: Option<Address>,
    pub ship_from: Option<Address>,
    pub orders: Vec<SlipOrder>,
    pub label_url: Option<String>,
    /// The label was bought in test mode and is not valid for shipping.
    #[serde(default)]
    pub test_label: bool,
    #[serde(default)]
    pub package_id: Option<String>,
    #[serde(default)]
    pub package_version: u64,
    #[serde(default)]
    pub packing_state: Option<String>,
    #[serde(default)]
    pub shipped: bool,
    #[serde(default)]
    pub tracking_number: Option<String>,
}

/// One size and provider mode's sheet as one PDF, for one hundred of the batch's packages.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sheet {
    pub size: String,
    pub mode: Option<String>,
    pub count: u64,
    /// Which hundred packages it covers, from 1.
    #[serde(default)]
    pub part: Option<u64>,
    /// The package numbers of its first and last label.
    #[serde(default)]
    pub first_package: Option<u64>,
    #[serde(default)]
    pub last_package: Option<u64>,
}

/// The most label sheets of one size and mode a batch prints as: five hundred orders, a hundred a sheet.
const MAX_SHEET_PARTS: u64 = 5;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Documents {
    pub attempt: String,
    pub package_count: u64,
    pub label_count: u64,
    #[serde(default)]
    pub test_label_count: u64,
    pub labels_ready: bool,
    pub omitted_count: u64,
    /// Shipped orders the seller still has to get marked shipped.
    #[serde(default)]
    pub to_mark_shipped_count: u64,
    pub packages: Vec<Slip>,
    #[serde(default)]
    pub sheets: Vec<Sheet>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageActionInput {
    pub batch: String,
    pub expected_version: String,
    pub idempotency_key: String,
    /// The order to tell its channel about again, for `retry`.
    #[serde(default)]
    pub record: Option<String>,
}

pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageDocuments<'_>>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let c: ChannelsMsg = req.t();
    let format = Format::read(route.format.as_deref());
    let Some(attempt) = route.batch.filter(|attempt| attempt_id(attempt)) else {
        return refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_batch_missing());
    };
    match call(&config, &headers, "documents", &json!({ "attempt": attempt })).await {
        Ok((status, value)) if status.is_success() => match serde_json::from_value::<Documents>(value) {
            Ok(documents) => req.page(html! {
                <Layout req={&req} viewer={Some(&viewer)} title={t.postage_docs_title()} head="">
                    <BatchDocumentsPage t={t} c={c} documents={&documents} format={format} />
                </Layout>
            }),
            Err(_) => read_failed(&req, Some(&viewer), unreadable(), None),
        },
        Ok((StatusCode::NOT_FOUND, _)) => refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_batch_missing()),
        Ok((status, _)) if matches!(status.as_u16(), 400 | 409 | 503) => {
            refused(&req, &viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable())
        }
        Ok((status, _)) => {
            read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None)
        }
        Err(()) => refused(&req, &viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable()),
    }
}

/// Forwards a seller's no-JavaScript package command to Fulfillment. The browser never calls the
/// platform API directly: this keeps the existing session and permission boundary on the host,
/// and the redirect makes a repeated form submission harmless to the page.
pub(crate) async fn package_action(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageDocumentAction<'_>>,
    Form(input): Form<PackageActionInput>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let segment = |value: &str| !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    let record = input.record.as_deref().filter(|record| segment(record));
    let valid_package = !route.package.is_empty() && !route.package.contains('/');
    let valid_action = matches!(route.action.as_str(), "pack" | "dispatch") || (route.action == "retry" && record.is_some());
    let expected_version = input.expected_version.parse::<u64>().ok();
    if !valid_package
        || !valid_action
        || !attempt_id(&input.batch)
        || expected_version.is_none()
        || !attempt_id(&input.idempotency_key)
    {
        return refused(&req, &viewer, StatusCode::BAD_REQUEST, t.postage_unavailable());
    }
    let expected_version = expected_version.expect("validated package version");
    let (action, body) = match (route.action.as_str(), record) {
        ("pack", _) => ("pack".to_owned(), json!({ "attempt": input.batch, "expectedVersion": expected_version, "mode": "all" })),
        ("retry", Some(record)) => (
            format!("write-back/{record}/retry"),
            json!({ "attempt": input.batch, "expectedVersion": expected_version, "attemptKey": input.idempotency_key }),
        ),
        _ => (
            "dispatch".to_owned(),
            json!({ "attempt": input.batch, "expectedVersion": expected_version, "idempotencyKey": input.idempotency_key }),
        ),
    };
    match call(&config, &headers, &format!("packages/{}/{action}", route.package), &body).await {
        Ok((status, _value)) if status.is_success() => {
            req.redirect(&url::PostageDocuments { batch: Some(&input.batch), format: None })
        }
        Ok((status, value)) => {
            let message = value["error"]["message"].as_str().unwrap_or_else(|| {
                if status.as_u16() == 404 { "Package not found." } else { "The package could not be updated." }
            });
            refused(&req, &viewer, if status.as_u16() == 404 { StatusCode::NOT_FOUND } else { StatusCode::CONFLICT }, message)
        }
        Err(()) => refused(&req, &viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable()),
    }
}

/// The label sizes a sheet can be.
const SIZES: [&str; 2] = ["4x6", "7x3"];

/// The batch's bought labels of one size and provider mode as one PDF, passed on as the API
/// composed it. Printing reads the labels again and never buys; a sheet that cannot be made says
/// why on a page.
pub(crate) async fn labels(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageLabels<'_>>,
) -> corten::Result<PageOr<Relay>> {
    let t: Pilot = req.t();
    let attempt = route.batch.filter(|attempt| attempt_id(attempt));
    let size = route.size.and_then(|size| SIZES.into_iter().find(|known| *known == size));
    let mode = route.mode.and_then(|mode| ["test", "production"].into_iter().find(|known| *known == mode));
    // No part is the first, so a link from before parts still prints what it did.
    let part = match route.part {
        None => Some(1),
        Some(text) => text.parse::<u64>().ok().filter(|part| (1..=MAX_SHEET_PARTS).contains(part)),
    };
    let (Some(attempt), Some(size), Some(mode), Some(part)) = (attempt, size, mode, part) else {
        return Ok(refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_batch_missing())?.into());
    };
    // The first part is asked for as before, so this host and an API from before parts agree.
    let body = if part > 1 {
        json!({ "attempt": attempt, "size": size, "mode": mode, "part": part })
    } else {
        json!({ "attempt": attempt, "size": size, "mode": mode })
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let sent = caller.request(Method::POST, &format!("{ROOT}/labels"), "fulfillment").timeout(WAIT).json(&body).send().await;
    let Ok(response) = sent else {
        return Ok(refused(&req, &viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable())?.into());
    };
    let status = response.status();
    let pdf = response.headers().get(header::CONTENT_TYPE).is_some_and(|value| value.as_bytes() == b"application/pdf");
    if status.is_success() && pdf {
        let bytes = response.bytes().await.map_err(|error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY))?;
        let mut kept = HeaderMap::new();
        kept.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/pdf"));
        let suffix = if part > 1 { format!("-{part}") } else { String::new() };
        let disposition = format!("inline; filename=\"labels-{size}-{mode}{suffix}.pdf\"");
        kept.insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&disposition).expect("ASCII"));
        kept.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        return Ok(Relay::new(StatusCode::OK, kept, Body::from(bytes)).into());
    }
    // The API says why in the seller's words: no labels of that size, or the sheet could not be made.
    let said = response.json::<serde_json::Value>().await.ok();
    let message = said.as_ref().and_then(|value| {
        let error = &value["error"];
        Some(
            t.postage_recovery(crate::text::pilot::PostageRecovery {
                reason: error["message"].as_str()?,
                action: error["nextAction"].as_str()?,
            })
            .to_string(),
        )
    });
    let page = match status.as_u16() {
        404 if message.is_none() => refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_batch_missing()),
        404 => refused(&req, &viewer, StatusCode::NOT_FOUND, message.as_deref().unwrap_or_default()),
        409 | 503 => {
            refused(&req, &viewer, StatusCode::SERVICE_UNAVAILABLE, message.as_deref().unwrap_or(t.postage_unavailable()))
        }
        _ if status.is_success() => read_failed(&req, Some(&viewer), unreadable(), None),
        _ => read_failed(&req, Some(&viewer), ApiError::Status { status, code: None, message: String::new() }, None),
    };
    Ok(page?.into())
}

fn refused(req: &Req, viewer: &Viewer, status: StatusCode, message: &str) -> HtmlResult {
    let t: Pilot = req.t();
    let title = t.postage_docs_title();
    req.page_with_status(
        status,
        html! { <Layout req={req} viewer={Some(viewer)} title={title} head="">{views::failed(title, message)}</Layout> },
    )
}
