//! A label batch's documents (Fulfillment's channel postage `documents`): its bought labels and a
//! packing slip for every package, both in package order. A combined package has one slip that
//! lists each order it holds. Printing reads what was bought and never buys again; this host only
//! renders what the API composed. The same page marks the packages shipped, all at once unless the
//! seller chooses some.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/sales/shipments/postage/documents?batch=..&format=..` | the documents, or 404 for a batch the seller cannot see |
//! | `POST /account/sales/shipments/postage/documents?batch=..&format=..` | marks the named packages shipped, then the documents; a package left unshipped is named there with the reason |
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
    app::{FULFILLMENT_MANAGE, Shared, VIEW as INVENTORY_VIEW, read_failed, url},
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
    #[serde(default)]
    pub set_name: Option<String>,
    #[serde(default)]
    pub number: Option<String>,
    #[serde(default)]
    pub condition: Option<String>,
    #[serde(default)]
    pub printing: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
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
    /// Names the order once it can have a return label; that page says whether it can now.
    #[serde(default)]
    pub return_record_id: Option<String>,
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

/// Why a slip names no sender: its storage location has no full name and address, the label's own
/// address cannot be told, or the locations could not be read just now.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FromMissing {
    NotSet,
    Changed,
    Unread,
}

/// One package's slip, and its label once bought.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slip {
    pub number: u64,
    /// Absent when the channel keeps the buyer's address and did not give it now.
    pub ship_to: Option<Address>,
    pub ship_from: Option<Address>,
    /// Why there is no ship-from. Absent from an API that does not say.
    #[serde(default)]
    pub ship_from_missing: Option<FromMissing>,
    pub orders: Vec<SlipOrder>,
    pub label_url: Option<String>,
    /// The label was bought in test mode and is not valid for shipping.
    #[serde(default)]
    pub test_label: bool,
    #[serde(default)]
    pub package_id: Option<String>,
    /// The package's first order, which names its label when it is voided. An API from before
    /// orders could have more than one label does not send it: there the package's id names it.
    #[serde(default)]
    pub record_id: Option<String>,
    #[serde(default)]
    pub package_version: u64,
    #[serde(default)]
    pub shipped: bool,
    /// It has a real label and is not marked shipped.
    #[serde(default)]
    pub can_ship: bool,
    /// Its label can still be given back to the carrier.
    #[serde(default)]
    pub can_void: bool,
    /// Its postage does not come back when it is given up.
    #[serde(default)]
    pub void_without_refund: bool,
    /// How giving its label back stands, once the seller asked: `asking` until the carrier answers.
    #[serde(default)]
    pub void: Option<String>,
    /// What the seller should know about that, in their words.
    #[serde(default)]
    pub void_note: Option<String>,
    #[serde(default)]
    pub tracking_number: Option<String>,
    /// It is one more label for its order, and why it was bought: `replacement` or `second-box`.
    #[serde(default)]
    pub another: Option<String>,
    /// A later label was bought in its place and still stands, so this one does not ship.
    #[serde(default)]
    pub replaced: bool,
    /// A purchase that replaces it is not settled, so it cannot be marked shipped until it is.
    #[serde(default)]
    pub replacing: bool,
    /// That purchase was confirmed and never started, so nothing was bought: the seller buys it or
    /// drops it on its own page.
    #[serde(default)]
    pub replacement_unstarted: bool,
    /// The batch that replaced it or is replacing it, for the seller to open.
    #[serde(default)]
    pub replaced_by: Option<String>,
    /// It is a label for a box more of its order, bought without knowing which cards are in the
    /// box: its slip lists none.
    #[serde(default)]
    pub contents_not_listed: bool,
    /// Another label can be asked for from here; its review says whether it can be bought.
    #[serde(default)]
    pub can_buy_another: bool,
    /// Why another label can be asked for: `replacement`, `second-box`. An eBay order is not
    /// offered a second box. Absent from an API that does not say, which decides at the review.
    #[serde(default)]
    pub another_reasons: Option<Vec<String>>,
}

impl Slip {
    /// What names this package's label when it is voided, and its place in the list of labels.
    pub fn label_id(&self) -> Option<&str> {
        self.record_id.as_deref().or(self.package_id.as_deref())
    }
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
    /// Some card details could not be read just now, so the slips may show only titles.
    #[serde(default)]
    pub card_details_incomplete: bool,
    /// Shipped orders the seller still has to get marked shipped.
    #[serde(default)]
    pub to_mark_shipped_count: u64,
    pub packages: Vec<Slip>,
    #[serde(default)]
    pub sheets: Vec<Sheet>,
}

/// The packages to mark shipped, each named by its id.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ShipInput {
    pub package: Vec<String>,
}

/// Why Fulfillment left a package unshipped.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LeftReason {
    Changed,
    Short,
    TestLabel,
    NoTracking,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftPackage {
    pub package_id: String,
    pub reason: LeftReason,
}

#[derive(Deserialize)]
struct Shipped {
    left: Vec<LeftPackage>,
}

/// What the seller must know about marking packages shipped when it did not all happen.
pub enum Notice {
    NoneChosen,
    Left(Vec<LeftPackage>),
    /// No answer came, so some packages may be marked shipped.
    Unconfirmed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageActionInput {
    pub batch: String,
    /// For `retry`, as are the rest.
    #[serde(default)]
    pub expected_version: String,
    #[serde(default)]
    pub idempotency_key: String,
    /// The order to tell its channel about again.
    #[serde(default)]
    pub record: Option<String>,
    /// For `void`: the seller was told the postage does not come back.
    #[serde(default)]
    pub without_refund: Option<String>,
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
    show(&req, &viewer, &config, &headers, &attempt, format, None).await
}

/// Marks the chosen packages shipped. Fulfillment ships each on its own and never twice, so sending
/// the form again is safe. When all of them are shipped the documents say so; otherwise the page is
/// drawn again as it now stands, with what was left.
pub(crate) async fn ship(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageDocuments<'_>>,
    Form(input): Form<ShipInput>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let format = Format::read(route.format.as_deref());
    let Some(attempt) = route.batch.filter(|attempt| attempt_id(attempt)) else {
        return refused(&req, &viewer, StatusCode::NOT_FOUND, t.postage_batch_missing());
    };
    let (status, notice) = if input.package.is_empty() {
        (StatusCode::BAD_REQUEST, Notice::NoneChosen)
    } else {
        let body = json!({ "attempt": attempt, "packageIds": input.package });
        match call(&config, &headers, "packages/ship", &body).await {
            Ok((status, value)) if status.is_success() => match serde_json::from_value::<Shipped>(value) {
                Ok(Shipped { left }) if left.is_empty() => {
                    return req.redirect(&url::PostageDocuments { batch: Some(&attempt), format: Some(format.as_str()) });
                }
                Ok(Shipped { left }) => (StatusCode::CONFLICT, Notice::Left(left)),
                Err(_) => (StatusCode::SERVICE_UNAVAILABLE, Notice::Unconfirmed),
            },
            _ => (StatusCode::SERVICE_UNAVAILABLE, Notice::Unconfirmed),
        }
    };
    show(&req, &viewer, &config, &headers, &attempt, format, Some((status, notice))).await
}

/// Reads the batch's documents as they stand and draws them, with `notice` above them.
async fn show(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    attempt: &str,
    format: Format,
    notice: Option<(StatusCode, Notice)>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let c: ChannelsMsg = req.t();
    let can_ship = viewer.actor.can(FULFILLMENT_MANAGE);
    let can_locate = viewer.actor.can(INVENTORY_VIEW);
    match call(config, headers, "documents", &json!({ "attempt": attempt })).await {
        Ok((status, value)) if status.is_success() => match serde_json::from_value::<Documents>(value) {
            Ok(documents) => {
                let (status, notice) = notice.map_or((StatusCode::OK, None), |(status, notice)| (status, Some(notice)));
                req.page_with_status(
                    status,
                    html! {
                        <Layout req={req} viewer={Some(viewer)} title={t.postage_docs_title()} head="">
                            <BatchDocumentsPage
                                t={t}
                                c={c}
                                documents={&documents}
                                format={format}
                                can_ship={can_ship}
                                can_locate={can_locate}
                                notice={notice.as_ref()}
                            />
                        </Layout>
                    },
                )
            }
            Err(_) => read_failed(req, Some(viewer), unreadable(), None),
        },
        Ok((StatusCode::NOT_FOUND, _)) => refused(req, viewer, StatusCode::NOT_FOUND, t.postage_batch_missing()),
        Ok((status, _)) if matches!(status.as_u16(), 400 | 409 | 503) => {
            refused(req, viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable())
        }
        Ok((status, _)) => read_failed(req, Some(viewer), ApiError::Status { status, code: None, message: String::new() }, None),
        Err(()) => refused(req, viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable()),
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
    if route.action == "void" && segment(&route.package) && attempt_id(&input.batch) {
        let without_refund = input.without_refund.as_deref() == Some("true");
        return void(&req, &viewer, &config, &headers, &input.batch, &route.package, without_refund).await;
    }
    let valid =
        route.action == "retry" && segment(&route.package) && attempt_id(&input.batch) && attempt_id(&input.idempotency_key);
    let (true, Some(record), Ok(expected_version)) =
        (valid, input.record.as_deref().filter(|record| segment(record)), input.expected_version.parse::<u64>())
    else {
        return refused(&req, &viewer, StatusCode::BAD_REQUEST, t.postage_unavailable());
    };
    let body = json!({ "attempt": input.batch, "expectedVersion": expected_version, "attemptKey": input.idempotency_key });
    match call(&config, &headers, &format!("packages/{}/write-back/{record}/retry", route.package), &body).await {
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

/// Gives a package's bought label back to the carrier, then shows the package as it stands. Asking
/// again continues the same void, so sending the form twice is safe. `without_refund` gives it up even
/// when its postage does not come back, and is sent only by a form that said so.
async fn void(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    batch: &str,
    package: &str,
    without_refund: bool,
) -> HtmlResult {
    let t: Pilot = req.t();
    let mut body = json!({ "attempt": batch, "recordId": package });
    if without_refund {
        body["withoutRefund"] = json!(true);
    }
    match call(config, headers, "void", &body).await {
        Ok((status, _)) if status.is_success() => {
            req.redirect(&url::PostageDocuments { batch: Some(batch), format: None }.at(views::LabelRowId(package)))
        }
        Ok((StatusCode::NOT_FOUND, _)) => refused(req, viewer, StatusCode::NOT_FOUND, t.postage_batch_missing()),
        Ok((StatusCode::CONFLICT, value)) => {
            let said = |key: &str| value["error"][key].as_str();
            let message = match (said("message"), said("nextAction")) {
                (Some(reason), Some(action)) => {
                    t.postage_recovery(crate::text::pilot::PostageRecovery { reason, action }).to_string()
                }
                _ => t.postage_unavailable().to_owned(),
            };
            refused(req, viewer, StatusCode::CONFLICT, &message)
        }
        _ => refused(req, viewer, StatusCode::SERVICE_UNAVAILABLE, t.postage_unavailable()),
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
