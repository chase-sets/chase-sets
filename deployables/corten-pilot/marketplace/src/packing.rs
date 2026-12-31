//! Packing a shipment (Fulfillment's `account-sale-shipment-packing`): the seller starts packing,
//! confirms each line (all of it, or one at a time, or by scanning a reference or a title), and
//! records the package as packed. Every rule is the API's: when packing may start, how many of a
//! line may be packed, and that every line is confirmed before the package is.
//!
//! Each write carries its attempt (the form's `SubmitKey`), sent as the `Idempotency-Key` the
//! Fulfillment API applies once and answers again with its first result. A refusal asks the API
//! what came of the attempt (`mutation-recovery`): one it applied before is applied. The page's
//! script remembers an attempt before it is sent, and a page that finds one it does not settle asks
//! the API about it (`check`); while the API cannot say, the page's writes are off.
//!
//! Each page after a write reads the shipment after it, so it never offers the step just made. A
//! write the API answers without a receipt (the same attempt again) is looked up for the shipment's
//! latest event, and the read waits for that (`last`). While the read is behind, the page reads
//! itself again as long as its receipt is good; after that it says the change is saved but not
//! shown yet, with a link that asks again.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/sales/shipments/{id}/packing` | the packing page, read after the write whose receipt it carries |
//! | `POST ../packing/start` | start packing, then the page |
//! | `POST ../packing/lines/{line}` | how many of the line are packed: the line, the progress and Finish in place, or the page |
//! | `POST ../packing/scan` | one more of the line a scan names, or what the scan matched |
//! | `POST ../pack` | the package packed, then the shipment's page |
use crate::recovery::attempt_text;
use std::time::Duration;

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::receipt::Receipt;
use serde::Serialize;

use crate::{
    api::{ApiError, Caller as Api, Packing as _, ShipmentDetail, ShipmentLine, Shipments as _, Side},
    app::{Shared, read_failed, sign_in, url},
    auth::{Shipper, Viewer},
    clock::Clock,
    text::{Pilot, ShipmentsMsg},
    views::{self, Layout},
};

/// What the packing page's address carries: the last write's receipt (`after_write`), the attempt
/// that answer settles (`done`), an attempt to ask the API about (`check`), and what the last scan
/// matched (`scan`, `line`).
#[derive(Clone, Debug, Default, Fields, Route)]
#[route(query)]
pub struct Place {
    pub after_write: Option<String>,
    pub done: Option<String>,
    pub check: Option<String>,
    pub scan: Option<Scanned>,
    pub line: Option<String>,
}

/// What a scan found (`handleScanSubmit`), written in the address as the word serde reads
/// (`UrlValue`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, corten::UrlValue)]
#[serde(rename_all = "kebab-case")]
pub enum Scanned {
    /// One more of the line is packed.
    Matched,
    /// The line it names is packed already.
    Complete,
    /// More than one line matched.
    Ambiguous,
    /// No line matched.
    None,
}

/// A write's form: its attempt.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct AttemptInput {
    pub attempt: Option<SubmitKey>,
}

/// A line's form: its attempt and how many are packed after it (the button pressed).
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct LineInput {
    pub attempt: Option<SubmitKey>,
    pub quantity: String,
}

/// The scan's form: its attempt, what was scanned or typed, and the receipt of the page's last
/// write, so the line's count is read after it.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct ScanInput {
    pub attempt: Option<SubmitKey>,
    pub code: String,
    pub after_write: String,
}

/// Finish's form: its attempt and the package count.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct PackInput {
    pub attempt: Option<SubmitKey>,
    pub package_count: String,
}

/// What the page says about the last write.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", content = "attempt", rename_all = "kebab-case")]
pub enum Outcome {
    /// Nothing to say.
    #[default]
    Ready,
    /// The answer settles the attempt: applied.
    Applied(String),
    /// The answer settles the attempt: nothing was applied, for `message`.
    Refused { attempt: String, message: String },
    /// The answer settles the attempt: there was nothing to send for it (a scan that packs nothing).
    Unsent(String),
    /// The API cannot say yet what came of the attempt: writes are off until it can.
    Uncertain(String),
}

impl Outcome {
    /// The attempt this answer settles: the browser forgets it.
    pub fn settles(&self) -> &str {
        match self {
            Outcome::Applied(attempt) | Outcome::Refused { attempt, .. } | Outcome::Unsent(attempt) => attempt,
            _ => "",
        }
    }

    /// The attempt this page could not confirm: the browser keeps it and does not ask again.
    pub fn unsettled(&self) -> &str {
        match self {
            Outcome::Uncertain(attempt) => attempt,
            _ => "",
        }
    }

    pub fn writes(&self) -> bool {
        !matches!(self, Outcome::Uncertain(_))
    }
}

/// What a shipment's page is drawn after (the packing page's, the shipment's and the command
/// center's).
pub(crate) struct Last {
    pub outcome: Outcome,
    /// The receipt its read waits for.
    pub after_write: Option<String>,
    /// Whether it reads itself again while the read is behind. One that does not says the change is
    /// not shown yet, with a link.
    pub again: bool,
}

impl Last {
    /// The answer to a refused write: `after_write` is the shipment's latest change, if it was asked for.
    pub fn refused(attempt: &str, message: String, after_write: Option<String>) -> Self {
        Last { outcome: Outcome::Refused { attempt: attempt.to_owned(), message }, after_write, again: false }
    }

    pub fn receipt(&self) -> Option<Receipt> {
        Receipt::from_param(self.after_write.as_deref())
    }
}

/// What the page at an address is drawn after, on shipment `id`: the attempt it asks about
/// (`check`), or the write that led to it (`done`). A write whose receipt is missing or too old to
/// wait for is looked up for the shipment's latest change.
pub(crate) async fn last(
    caller: &Api<'_>,
    id: &str,
    after_write: Option<String>,
    done: Option<String>,
    check: Option<String>,
) -> Last {
    let asked = check.is_some();
    let Some(attempt) = check.or(done) else {
        return Last { outcome: Outcome::Ready, after_write, again: true };
    };
    let valid = crate::recovery::valid_attempt(&attempt);
    if !asked && (!valid || Receipt::from_param(after_write.as_deref()).is_some()) {
        return Last { outcome: Outcome::Applied(attempt), after_write, again: true };
    }
    let uncertain = |attempt| Last { outcome: Outcome::Uncertain(attempt), after_write: None, again: false };
    if !valid {
        return uncertain(attempt);
    }
    match caller.packing_attempt(id, &attempt).await {
        Ok(found) => {
            let after_write = found.receipt().map(|r| r.param());
            if !asked || found.applied() {
                Last { outcome: Outcome::Applied(attempt), after_write, again: false }
            } else if found.refused() {
                Last::refused(&attempt, String::new(), after_write)
            } else {
                uncertain(attempt)
            }
        }
        Err(error) => {
            tracing::warn!("the packing attempt check failed: {error}");
            uncertain(attempt)
        }
    }
}

/// A line's own word after a write (`PackingLine`'s status).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum LineState {
    Saved,
    Matched,
    Failed(String),
}

/// The packing page: the shipment (none while it is catching up with a write), the receipt of the
/// last write, and what the page says.
#[derive(Serialize, ToJson)]
pub struct PackingScreen {
    pub shipment: Option<ShipmentDetail>,
    /// The page has waited long enough for the shipment, and does not read itself again.
    pub late: bool,
    pub after_write: Option<String>,
    pub outcome: Outcome,
    pub scan: Option<(Scanned, String)>,
    /// The line the last write or scan was about, and what it says.
    pub line: Option<(String, LineState)>,
}

impl PackingScreen {
    /// Whether packing may go on: not while a write's outcome is unknown, nor while a dispute of the
    /// payment holds the order.
    pub fn writes(&self) -> bool {
        self.outcome.writes() && !self.shipment.as_ref().is_some_and(|s| s.payment_hold.is_some())
    }
}

/// The page, read after `after_write`; a shipment not read yet after a write is the pending page,
/// which reads itself again.
pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sale_shipments::Packing<'_>>,
) -> HtmlResult {
    let (id, place) = (route.id, route.place);
    let caller = config.platform.caller(&headers, config.proto, None);
    let last = last(&caller, &id, place.after_write, place.done.clone(), place.check).await;
    let scan = place.scan.zip(place.line.clone());
    let line = match &scan {
        Some((Scanned::Matched, line)) => Some((line.clone(), LineState::Matched)),
        _ => None,
    };
    let line = line.or_else(|| place.done.as_ref().zip(place.line.clone()).map(|(_, line)| (line, LineState::Saved)));
    render(&req, &viewer, &config, &headers, &id, last, scan, line, StatusCode::OK).await
}

#[allow(clippy::too_many_arguments)]
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    last: Last,
    scan: Option<(Scanned, String)>,
    line: Option<(String, LineState)>,
    status: StatusCode,
) -> HtmlResult {
    let clock = Clock::of(req);
    let receipt = last.receipt();
    let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
    let shipment = match caller.shipment(Side::Seller, id).await {
        Ok(shipment) => Some(shipment),
        // The write's projection is not readable yet (marketplace's `recoverTransient`).
        Err(error) if receipt.is_some() && error.catching_up() => None,
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => {
            return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND));
        }
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let pending = shipment.is_none();
    let Last { outcome, after_write, again } = last;
    let screen = PackingScreen { shipment, late: pending && !again, after_write, outcome, scan, line };
    let t: ShipmentsMsg = req.t();
    let head = html! {
        if pending && again {
            <ReadAgain after={Duration::from_secs(2)} />
        }
    };
    let view = html! { <views::PackingPage t={t} p={req.t()} clock={clock} viewer={viewer} id={id} screen={&screen} /> };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.pack_route_pack_shipment_marketplace()} head={head}>
            {view}
        </Layout>
    };
    if status == StatusCode::OK { req.screen(&screen, page) } else { req.page_with_status(status, page) }
}

/// What a write's failed call means (the command center's too).
pub(crate) enum Failed {
    /// The API applied this attempt before (the same form, sent again).
    AppliedBefore,
    /// Refused, with the API's words: nothing was applied. `after_write` is the shipment's latest
    /// change, which the page that says so reads after.
    Refused {
        message: String,
        after_write: Option<String>,
    },
    SignIn,
    /// Refused, but the API cannot say whether this attempt was applied before (mutation-recovery
    /// failed): the page that asks about it, which says it could not confirm the write, with every
    /// write off.
    Uncertain,
    /// No answer that says what happened: the error page; the browser keeps its record.
    Unknown(corten::Error),
}

pub(crate) async fn failed(caller: &Api<'_>, id: &str, attempt: &str, error: ApiError) -> Failed {
    if error.status() == Some(StatusCode::UNAUTHORIZED) {
        return Failed::SignIn;
    }
    let Some(message) = error.refusal().map(str::to_owned) else {
        return Failed::Unknown(corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY));
    };
    match caller.packing_attempt(id, attempt).await {
        Ok(found) if found.applied() => Failed::AppliedBefore,
        Ok(found) => Failed::Refused { message, after_write: found.receipt().map(|r| r.param()) },
        Err(lookup) => {
            tracing::warn!("the packing attempt check after a refusal ({message}) failed: {lookup}");
            Failed::Uncertain
        }
    }
}

/// The packing page asking the API about `attempt` (`check`), after a write it cannot confirm or
/// cannot show in place.
fn uncertain(req: &Req, id: &str, attempt: &str) -> HtmlResult {
    req.redirect(&url::Packing { id, place: Place { check: Some(attempt.to_owned()), ..Place::default() } })
}

/// The packing page after an applied write: read after its receipt, saying it settles `attempt`.
fn applied(
    req: &Req,
    id: &str,
    attempt: &str,
    receipt: Option<Receipt>,
    line: Option<&str>,
    scan: Option<Scanned>,
) -> HtmlResult {
    let place = Place {
        after_write: receipt.map(|r| r.param()),
        done: Some(attempt.to_owned()),
        check: None,
        scan,
        line: line.map(str::to_owned),
    };
    let to = url::Packing { id, place };
    match line {
        Some(line) => req.redirect(&to.at(views::PackingLineId(line))),
        None => req.redirect(&to),
    }
}

pub(crate) async fn start(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sale_shipments::PackingStart<'_>>,
    Form(input): Form<AttemptInput>,
) -> HtmlResult {
    let id = route.id;
    let caller = config.platform.caller(&headers, config.proto, None);
    let attempt = attempt_text(&input.attempt);
    match caller.start_packing(&id, attempt).await {
        Ok(receipt) => applied(&req, &id, attempt, receipt, None, None),
        Err(error) => match failed(&caller, &id, attempt, error).await {
            Failed::AppliedBefore => applied(&req, &id, attempt, None, None, None),
            Failed::Refused { message, after_write } => {
                let last = Last::refused(attempt, message, after_write);
                render(&req, &viewer, &config, &headers, &id, last, None, None, StatusCode::UNPROCESSABLE_ENTITY).await
            }
            Failed::Uncertain => uncertain(&req, &id, attempt),
            Failed::SignIn => sign_in(&req),
            Failed::Unknown(error) => Err(error),
        },
    }
}

/// How many of a line are packed: a whole number (`Number(..)`); the API checks the rest.
fn quantity(text: &str) -> Option<u64> {
    text.trim().parse().ok()
}

pub(crate) async fn line(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sale_shipments::PackingLine<'_>>,
    Form(input): Form<LineInput>,
) -> HtmlResult {
    let (id, line) = (route.id, route.line);
    let p: Pilot = req.t();
    let Some(count) = quantity(&input.quantity) else {
        let last = Last::refused(attempt_text(&input.attempt), p.packing_quantity_invalid().to_owned(), None);
        return refused(&req, &viewer, &config, &headers, &id, &line, last, None).await;
    };
    set(&req, &viewer, &config, &headers, &id, &line, count, attempt_text(&input.attempt), None).await
}

/// Set how many of `line` are packed, then the line, the progress and Finish in place (with the
/// script) or the page.
#[allow(clippy::too_many_arguments)]
async fn set(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    line: &str,
    count: u64,
    attempt: &str,
    scan: Option<Scanned>,
) -> HtmlResult {
    let caller = config.platform.caller(headers, config.proto, None);
    let receipt = match caller.set_packed(id, line, count, attempt).await {
        Ok(receipt) => receipt,
        Err(error) => match failed(&caller, id, attempt, error).await {
            Failed::AppliedBefore => None,
            Failed::Refused { message, after_write } => {
                let last = Last::refused(attempt, message, after_write);
                return refused(req, viewer, config, headers, id, line, last, scan).await;
            }
            Failed::Uncertain => return uncertain(req, id, attempt),
            Failed::SignIn => return sign_in(req),
            Failed::Unknown(error) => return Err(error),
        },
    };
    // Without a receipt there is nothing for this read to wait for: the page looks the attempt up.
    if let Some(script) = req.action().filter(|_| receipt.is_some()) {
        let waiting = config.platform.caller(headers, config.proto, receipt.as_ref());
        // Read after the write; a read that is behind falls back to the page, which waits.
        if let Ok(shipment) = waiting.shipment(Side::Seller, id).await {
            let state = if scan.is_some() { LineState::Matched } else { LineState::Saved };
            let screen = PackingScreen {
                shipment: Some(shipment),
                late: false,
                after_write: receipt.map(|r| r.param()),
                outcome: Outcome::Applied(attempt.to_owned()),
                scan: scan.map(|s| (s, line.to_owned())),
                line: Some((line.to_owned(), state)),
            };
            return patch(req, script, viewer, id, &screen, StatusCode::OK);
        }
    }
    applied(req, id, attempt, receipt, Some(line), scan)
}

/// The parts a line write changes, as a patch: the status, the scan, the line, the progress and
/// Finish.
fn patch(
    req: &Req,
    script: corten::Action<'_>,
    viewer: &Viewer,
    id: &str,
    screen: &PackingScreen,
    status: StatusCode,
) -> HtmlResult {
    let t: ShipmentsMsg = req.t();
    script.patch_with_status(status, html! { <views::PackingParts t={t} p={req.t()} viewer={viewer} id={id} screen={screen} /> })
}

/// A line write the API refused: the line says why, in place or on the page (422).
#[allow(clippy::too_many_arguments)]
async fn refused(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    id: &str,
    line: &str,
    last: Last,
    scan: Option<Scanned>,
) -> HtmlResult {
    let message = match &last.outcome {
        Outcome::Refused { message, .. } => message.clone(),
        _ => String::new(),
    };
    let status = StatusCode::UNPROCESSABLE_ENTITY;
    let state = Some((line.to_owned(), LineState::Failed(message)));
    let scan = scan.map(|s| (s, line.to_owned()));
    if let Some(script) = req.action() {
        let receipt = last.receipt();
        let caller = config.platform.caller(headers, config.proto, receipt.as_ref());
        match caller.shipment(Side::Seller, id).await {
            Ok(shipment) => {
                let Last { outcome, after_write, .. } = last;
                let screen = PackingScreen { shipment: Some(shipment), late: false, after_write, outcome, scan, line: state };
                return patch(req, script, viewer, id, &screen, status);
            }
            // The page in the browser is behind the shipment: the one that asks about the attempt says so.
            Err(error) if receipt.is_some() && error.catching_up() => return uncertain(req, id, last.outcome.settles()),
            Err(error) => return read_failed(req, Some(viewer), error, None),
        }
    }
    render(req, viewer, config, headers, id, last, scan, state, status).await
}

/// The line a scan names (`findScannedLine`): a reference exactly (the line's, its order line's,
/// its catalog item's or product's, or the short form of one), else a title containing it.
pub fn find<'a>(lines: &'a [ShipmentLine], code: &str) -> Result<Option<&'a ShipmentLine>, ()> {
    let code = code.trim().to_lowercase();
    if code.is_empty() {
        return Ok(None);
    }
    let one = |found: Vec<&'a ShipmentLine>| match found.len() {
        0 => Ok(None),
        1 => Ok(Some(found[0])),
        _ => Err(()),
    };
    let keys = |line: &ShipmentLine| {
        [
            line.line_id.clone(),
            line.order_line_id.clone(),
            line.catalog_catalog_item_id.clone(),
            line.product_id.clone(),
            short_reference(&line.line_id),
            short_reference(&line.order_line_id),
            short_reference(&line.product_id),
        ]
        .map(|key| key.trim().to_lowercase())
    };
    match one(lines.iter().filter(|line| keys(line).contains(&code)).collect())? {
        Some(line) => Ok(Some(line)),
        None => one(lines.iter().filter(|line| line.item_title.trim().to_lowercase().contains(&code)).collect()),
    }
}

/// A reference's short form (`shortReference`): what follows its prefix, its last eight
/// characters, upper case.
pub fn short_reference(value: &str) -> String {
    let suffix = value.split('_').nth(1).unwrap_or(value);
    let count = suffix.chars().count();
    let tail: String = if count > 8 { suffix.chars().skip(count - 8).collect() } else { suffix.to_owned() };
    tail.to_uppercase()
}

pub(crate) async fn scan(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sale_shipments::PackingScan<'_>>,
    Form(input): Form<ScanInput>,
) -> HtmlResult {
    let id = route.id;
    let receipt = Receipt::from_param(Some(input.after_write.as_str()).filter(|r| !r.is_empty()));
    let caller = config.platform.caller(&headers, config.proto, receipt.as_ref());
    let shipment = match caller.shipment(Side::Seller, &id).await {
        Ok(shipment) => shipment,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let found = find(&shipment.lines, &input.code);
    let (scanned, line) = match found {
        Err(()) => (Scanned::Ambiguous, None),
        Ok(None) => (Scanned::None, None),
        Ok(Some(line)) if line.packed() >= line.quantity => (Scanned::Complete, Some(line)),
        Ok(Some(line)) => {
            let (line_id, count) = (line.line_id.clone(), line.packed() + 1);
            return set(
                &req,
                &viewer,
                &config,
                &headers,
                &id,
                &line_id,
                count,
                attempt_text(&input.attempt),
                Some(Scanned::Matched),
            )
            .await;
        }
    };
    // Nothing to write: what the scan found, in place or on the page. The attempt was not sent, and
    // the browser remembers it, so the answer settles it.
    let line = line.map(|l| l.line_id.clone());
    let line_id = line.clone().unwrap_or_default();
    let screen = PackingScreen {
        shipment: Some(shipment),
        late: false,
        after_write: receipt.map(|r| r.param()),
        outcome: Outcome::Unsent(attempt_text(&input.attempt).to_owned()),
        scan: Some((scanned, line_id.clone())),
        line: line.map(|l| (l, LineState::Matched)),
    };
    if let Some(script) = req.action() {
        return patch(&req, script, &viewer, &id, &screen, StatusCode::OK);
    }
    let place =
        Place { after_write: screen.after_write.clone(), done: None, check: None, scan: Some(scanned), line: Some(line_id) };
    req.redirect(&url::Packing { id: &id, place })
}

pub(crate) async fn pack(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<crate::app::url::sale_shipments::Pack<'_>>,
    Form(input): Form<PackInput>,
) -> HtmlResult {
    let id = route.id;
    let p: Pilot = req.t();
    let attempt = attempt_text(&input.attempt);
    let Some(packages) = quantity(&input.package_count).filter(|n| *n >= 1) else {
        let last = Last::refused(attempt, p.packing_package_count_invalid().to_owned(), None);
        return render(&req, &viewer, &config, &headers, &id, last, None, None, StatusCode::UNPROCESSABLE_ENTITY).await;
    };
    let caller = config.platform.caller(&headers, config.proto, None);
    let receipt = match caller.pack(&id, packages, attempt).await {
        Ok(receipt) => receipt,
        Err(error) => match failed(&caller, &id, attempt, error).await {
            Failed::AppliedBefore => None,
            Failed::Refused { message, after_write } => {
                let last = Last::refused(attempt, message, after_write);
                return render(&req, &viewer, &config, &headers, &id, last, None, None, StatusCode::UNPROCESSABLE_ENTITY).await;
            }
            Failed::Uncertain => return uncertain(&req, &id, attempt),
            Failed::SignIn => return sign_in(&req),
            Failed::Unknown(error) => return Err(error),
        },
    };
    // The shipment's page, read after the write, as marketplace's `navigateAfterWrite` does,
    // saying it settles the attempt (the shipment's page remembers its own actions' attempts).
    let place =
        crate::shipments::SalePlace { after_write: receipt.map(|r| r.param()), done: Some(attempt.to_owned()), check: None };
    req.redirect(&url::SaleShipment { id: &id, place })
}

#[cfg(test)]
mod tests {
    use super::{find, short_reference};
    use crate::api::ShipmentLine;

    fn line(id: &str, title: &str) -> ShipmentLine {
        ShipmentLine {
            line_id: format!("shl_{id}0000000000"),
            order_line_id: format!("orl_{id}1111111111"),
            catalog_catalog_item_id: format!("cat_{id}"),
            product_id: format!("cat_{id}::nm"),
            item_title: title.into(),
            quantity: 2,
            ..ShipmentLine::default()
        }
    }

    #[test]
    fn a_reference_is_its_last_eight_characters_after_the_prefix() {
        assert_eq!(short_reference("shl_01ABCDEFGHJK"), "CDEFGHJK");
        assert_eq!(short_reference("shl_abc"), "ABC");
        assert_eq!(short_reference("plain"), "PLAIN");
    }

    #[test]
    fn a_scan_finds_a_reference_exactly_then_a_title() {
        let lines = [line("a", "Charizard ex"), line("b", "Charizard V")];
        assert_eq!(find(&lines, "  CAT_A ").unwrap().map(|l| l.item_title.as_str()), Some("Charizard ex"));
        assert_eq!(find(&lines, "00000000").map(|l| l.is_some()), Err(()), "two lines end so");
        assert_eq!(find(&lines, "orl_b1111111111").unwrap().map(|l| l.item_title.as_str()), Some("Charizard V"));
        assert_eq!(find(&lines, "ex").unwrap().map(|l| l.item_title.as_str()), Some("Charizard ex"));
        assert!(find(&lines, "charizard").is_err(), "two titles");
        assert!(find(&lines, "pikachu").unwrap().is_none());
        assert!(find(&lines, " ").unwrap().is_none());
    }
}
