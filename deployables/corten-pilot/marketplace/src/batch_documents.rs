//! A label batch's documents (Fulfillment's channel postage `documents`): its bought labels and a
//! packing slip for every package, both in package order. A combined package has one slip that
//! lists each order it holds. Printing reads what was bought and never buys again; this host only
//! renders what the API composed.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/sales/shipments/postage/documents?batch=..&format=..` | the documents, or 404 for a batch the seller cannot see |
use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::Deserialize;
use serde_json::json;

use crate::{
    api::ApiError,
    app::{Shared, read_failed, url},
    auth::{Shipper, Viewer},
    packing_slips::Format,
    postage::{attempt_id, call, unreadable},
    text::Pilot,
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
}

/// One package's slip, and its label once bought.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slip {
    pub number: u64,
    pub ship_to: Address,
    pub ship_from: Option<Address>,
    pub orders: Vec<SlipOrder>,
    pub label_url: Option<String>,
    /// The label was bought in test mode and is not valid for shipping.
    #[serde(default)]
    pub test_label: bool,
}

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
    pub packages: Vec<Slip>,
}

pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageDocuments<'_>>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let format = Format::read(route.format.as_deref());
    let Some(attempt) = route.batch.filter(|attempt| attempt_id(attempt)) else {
        return refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_batch_missing());
    };
    match call(&config, &headers, "documents", &json!({ "attempt": attempt })).await {
        Ok((status, value)) if status.is_success() => match serde_json::from_value::<Documents>(value) {
            Ok(documents) => req.page(html! {
                <Layout req={&req} viewer={Some(&viewer)} title={t.postage_docs_title()} head="">
                    <BatchDocumentsPage t={t} documents={&documents} format={format} />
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

fn refused(req: &Req, viewer: &Viewer, status: StatusCode, message: &str) -> HtmlResult {
    let t: Pilot = req.t();
    let title = t.postage_docs_title();
    req.page_with_status(
        status,
        html! { <Layout req={req} viewer={Some(viewer)} title={title} head="">{views::failed(title, message)}</Layout> },
    )
}
