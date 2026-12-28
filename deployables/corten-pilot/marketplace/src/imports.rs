//! Inventory import (Inventory's `account-inventory-imports`): upload or paste a CSV, follow its
//! validation, review a batch's rows and commit the accepted ones.
//!
//! Validation and commit are durable jobs. Where marketplace's page subscribes from the browser to
//! the job's event stream, the pilot reads the job when the page is read and, while it runs, reads
//! the page again every two seconds (`ReadAgain`), so it works without a script. A finished job
//! sends the page to its batch, with the job's receipt so the read waits for it.
//!
//! A new import is sent once per form: the form's `SubmitKey` is the `Inventory-Mutation-Attempt`,
//! so the same form sent again is the same job. A row's fix is sent the same way, with the row's
//! version and fingerprint as the drawer read them, so Inventory refuses a fix to a row that
//! changed since. Which rows need the seller, whether a batch can commit and the next row to
//! resolve are Inventory's answers, read from the batch and from a resolve.
//!
//! A batch the paired connector read in from the seller's live TCGplayer listings (its
//! `connector_shadow`) is a check that is never applied: the page shows what it would change,
//! read-only, and reads again while it is still being checked. Inventory refuses a commit or a fix
//! to one; the pilot does not send them either.
//!
//! The recent batches and the storage locations are reads the page can go without: one that
//! fails for now (no answer, a 408, 429 or 5xx) leaves its part empty with a notice and Check
//! again, as marketplace's `secondaryRead` does. The writes wait (their buttons are disabled)
//! while a job is followed or the batch's read is catching up, and the two that name a location
//! (Check rows and Save fix) while the locations cannot be read.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/inventory/imports?jobId=..` | the upload form and the recent batches; a job's progress, or its batch once done |
//! | `POST /account/inventory/imports` | start a batch's validation: 303 to the page with the job, or the page with the API's refusal (422) |
//! | `GET /account/inventory/imports/template.csv`, `../export.csv` | the native template, or the account's inventory, as the API sends it |
//! | `GET /account/inventory/imports/{batch}?offset=..&jobId=..` | a batch: its summary, 100 rows from `offset`, Commit when it can |
//! | `POST /account/inventory/imports/{batch}/commit` | commit the accepted rows: 303 to the batch with the job |
use crate::recovery::attempt_text;
use corten::{
    Relay,
    http::{Body, HeaderMap, StatusCode, header},
    prelude::*,
};
use platform::receipt::Receipt;
use serde::{Deserialize, Serialize};

use crate::{
    api::{
        ApiError, ConnectorShadow, ImportBatch, ImportBatchDetail, ImportRow, Imports as _, Inventory as _, Location, NewImport,
        RowFix,
    },
    app::{Shared, read_failed, url},
    auth::{Seller, Viewer},
    items::Raw,
    listing_new::{self, Catalog, Draft, first},
    recovery::valid_attempt,
    text::ImportsMsg,
    uploads::{self, Limits, Over},
    views::{self, Layout},
};

/// A CSV file up to 8 MiB; the form with it up to 9 MiB.
pub const LIMITS: Limits = Limits { file: 8 * 1024 * 1024, files: 1, whole: 9 * 1024 * 1024 };

/// The CSV sources a seller may upload (`listInventoryImportSources` of kind `csv`), in
/// marketplace's order.
pub const SOURCES: [&str; 6] = ["native-csv", "tcgplayer-csv", "ebay-csv", "shopify-csv", "whatnot-csv", "cardtrader-csv"];
pub const MODES: [&str; 2] = ["add", "replace"];

/// What an import page's address carries: the job to follow, the batch's row page, and the receipt
/// of the write the page follows.
#[derive(Clone, Debug, Default, Deserialize, Route)]
#[route(query)]
pub struct Place {
    #[serde(rename = "jobId")]
    pub job_id: Option<String>,
    pub offset: Option<String>,
    pub after_write: Option<String>,
    /// The row the resolution drawer is open on (marketplace's `resolveRowId`).
    #[serde(rename = "resolveRowId")]
    pub resolve_row_id: Option<String>,
    /// `open` when the page was paged through a connector's check, so its listings stay open.
    pub listings: Option<String>,
}

impl Place {
    /// The first row shown: a whole number, else the first.
    pub fn offset(&self) -> u64 {
        self.offset.as_deref().and_then(|o| o.trim().parse().ok()).unwrap_or(0)
    }

    fn job(&self) -> Option<&str> {
        self.job_id.as_deref().map(str::trim).filter(|j| !j.is_empty())
    }

    fn resolving(&self) -> Option<&str> {
        self.resolve_row_id.as_deref().map(str::trim).filter(|r| !r.is_empty())
    }

    fn listings_open(&self) -> bool {
        self.listings.as_deref() == Some("open")
    }
}

/// A connector's check at `offset`, with its listings open: its own Previous and Next.
pub fn listings_href(batch: &str, offset: u64) -> String {
    let place = Place { offset: (offset > 0).then(|| offset.to_string()), listings: Some("open".to_owned()), ..Place::default() };
    url::ImportBatch { batch, place }.href()
}

/// Where a connector's check stands, as Inventory's status for its batch says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckState {
    /// Still being read.
    Reading,
    /// Read: its counts are the whole check.
    Done,
    /// Read, but not every listing in the capture was (Inventory's `ambiguous`).
    Partial,
    /// It did not finish (`failed-safe`, or any status a check does not reach when it works).
    Unfinished,
}

pub fn check_state(batch: &ImportBatch) -> CheckState {
    match batch.status.as_str() {
        "validating" => CheckState::Reading,
        "ready-to-commit" => CheckState::Done,
        "ambiguous" => CheckState::Partial,
        _ => CheckState::Unfinished,
    }
}

/// A batch's page at `offset`, with nothing else.
pub fn batch_href(batch: &str, offset: u64) -> String {
    let place = Place { offset: (offset > 0).then(|| offset.to_string()), ..Place::default() };
    url::ImportBatch { batch, place }.href()
}

/// A batch's page at `offset` with the drawer open on `row`, or closed.
pub fn resolve_href(batch: &str, offset: u64, row: Option<&str>) -> String {
    let place =
        Place { offset: (offset > 0).then(|| offset.to_string()), resolve_row_id: row.map(str::to_owned), ..Place::default() };
    url::ImportBatch { batch, place }.href()
}

/// The drawer's fields (`ImportRowResolutionForm`): the picker's, which are Create listing's
/// (`q`, `choose`, `change`, `redraw`, `catalogItemId` and `option.<dimension>`), the storage
/// location, the row page to come back to, the row's facts as the drawer read them, and the
/// form's `SubmitKey` (the fix's attempt).
#[derive(Fields)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct FixFields {
    pub q: String,
    pub choose: String,
    pub change: String,
    pub redraw: String,
    pub catalog_item_id: String,
    pub storage_location_id: String,
    pub offset: String,
    pub expected_row_version: String,
    pub expected_row_fingerprint: String,
    pub attempt: Option<SubmitKey>,
}

/// The resolution drawer, open on a row that still needs the seller (`activeResolutionRow`).
#[derive(Clone, Debug, Serialize)]
pub struct Fixing {
    pub row: ImportRow,
    /// Its place among the rows that need the seller, from 1, and how many there are.
    pub position: usize,
    pub total: usize,
    #[serde(skip)]
    pub catalog: Catalog,
    #[serde(skip)]
    pub draft: Draft,
    pub storage_location_id: String,
    /// The API's refusal of the fix last sent, or why it was not sent.
    pub error: Option<String>,
}

impl Fixing {
    /// The chosen catalog item with every option it needs (`canApplyRowFix`).
    pub fn ready(&self) -> Option<(&crate::api::CatalogItem, &crate::items::Picks)> {
        self.catalog.ready()
    }
}

/// The picker's draft for `row`: what the form sent, else the row's own item and options, else
/// its name or note to search for (`initialCatalogItemPickerState`).
fn row_draft(row: &ImportRow, raw: &Raw) -> Draft {
    let f = FixFields::FIELDS;
    let sent = [f.q, f.choose, f.change, f.catalog_item_id, f.redraw].iter().any(|name| raw.contains_key(name.as_str()));
    if sent {
        return Draft::read(raw);
    }
    let mut draft = Draft::read(&Raw::new());
    match &row.catalog_item_id {
        Some(item) => {
            draft.catalog_item_id = item.clone();
            draft.options = row.selected_options.iter().map(|s| (s.dimension_id.clone(), s.option_id.clone())).collect();
        }
        None => {
            let name = row.external_reference.as_ref().and_then(|r| r.display_name.as_deref());
            draft.q = name.or(row.row_note.as_deref()).unwrap_or_default().trim().to_owned();
        }
    }
    draft
}

/// The drawer for the row the address names, if it still needs the seller; a row already
/// resolved closes it, as marketplace's stale link does.
async fn fixing(
    caller: &crate::api::Caller<'_>,
    detail: &ImportBatchDetail,
    row_id: Option<&str>,
    raw: &Raw,
    error: Option<String>,
) -> Option<Fixing> {
    let open = unresolved(detail);
    let position = open.iter().position(|row| Some(row.row_id.as_str()) == row_id)?;
    let row = open[position].clone();
    let draft = row_draft(&row, raw);
    let catalog = listing_new::catalog(caller, &draft).await;
    let sent = first(raw, FixFields::FIELDS.storage_location_id.as_str());
    let storage_location_id = if sent.is_empty() { row.storage_location_id.clone().unwrap_or_default() } else { sent };
    Some(Fixing { position: position + 1, total: open.len(), row, catalog, draft, storage_location_id, error })
}

/// The upload form's fields, in marketplace's names.
#[derive(Fields)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct ImportFields {
    source_key: String,
    quantity_mode: String,
    default_storage_location_id: String,
    file: String,
    csv_text: String,
    /// The form's `SubmitKey`: the import's attempt.
    attempt: Option<SubmitKey>,
}

/// The Commit form's one field: its `SubmitKey`, the commit's attempt.
#[derive(Fields)]
pub struct CommitFields {
    pub attempt: Option<SubmitKey>,
}

/// What the upload form shows: what was sent (a refused import keeps it) and the API's refusal.
#[derive(Clone, Debug, Serialize)]
pub struct Upload {
    pub source_key: String,
    pub quantity_mode: String,
    pub default_storage_location_id: String,
    pub csv_text: String,
    pub error: Option<String>,
    pub ebay_conflict: bool,
}

impl Default for Upload {
    fn default() -> Self {
        Upload {
            source_key: SOURCES[0].to_owned(),
            quantity_mode: MODES[0].to_owned(),
            default_storage_location_id: String::new(),
            csv_text: String::new(),
            error: None,
            ebay_conflict: false,
        }
    }
}

/// What a running job says (`activeJob`).
#[derive(Clone, Debug, Serialize)]
pub struct JobNotice {
    pub failed: bool,
    pub message: Option<String>,
}

/// What the page shows and what a data client gets.
#[derive(Serialize, ToJson)]
pub struct ImportsScreen {
    pub batches: Vec<ImportBatch>,
    pub locations: Vec<Location>,
    /// The recent batches could not be read for now (`batchesLoadMessage`).
    pub batches_unavailable: bool,
    /// The storage locations could not be read for now (`storageLocationsLoadMessage`).
    pub locations_unavailable: bool,
    pub detail: Option<ImportBatchDetail>,
    /// The batch was asked for after a write its read has not caught up with.
    pub pending: bool,
    pub job: Option<JobNotice>,
    /// No answer came to the upload, or to importing the batch shown, and Inventory holds no
    /// result for it yet.
    pub unconfirmed: bool,
    pub upload: Upload,
    pub offset: u64,
    /// The resolution drawer, when the address opens it on a row that needs the seller.
    pub fixing: Option<Fixing>,
    /// A connector's check's listings are open (the page was paged through them).
    pub listings_open: bool,
    /// The page's own address, which Check again reads again.
    #[serde(skip)]
    pub here: String,
}

impl ImportsScreen {
    /// The page at `here` with its two shared reads and nothing else.
    fn at(lists: Lists, here: String) -> Self {
        ImportsScreen {
            batches: lists.batches,
            locations: lists.locations,
            batches_unavailable: lists.batches_unavailable,
            locations_unavailable: lists.locations_unavailable,
            detail: None,
            pending: false,
            job: None,
            unconfirmed: false,
            upload: Upload::default(),
            offset: 0,
            fixing: None,
            listings_open: false,
            here,
        }
    }

    /// Whether the page's writes wait (`writesDisabled`): a job the address follows, a batch
    /// whose read has not caught up with the write the page follows, or one whose rows may
    /// already be going in. An upload no answer came to only makes a batch to review, so its form
    /// stays on.
    pub fn writes_wait(&self) -> bool {
        self.job.is_some() || self.pending || (self.unconfirmed && self.detail.is_some())
    }

    /// Whether a write that names a storage location waits: as every write, and while the
    /// locations cannot be read.
    pub fn location_writes_wait(&self) -> bool {
        self.writes_wait() || self.locations_unavailable
    }

    /// The batch shown, when the paired connector read it in: a check that is never applied.
    pub fn shadow(&self) -> Option<&ConnectorShadow> {
        self.detail.as_ref().and_then(|detail| detail.batch.connector_shadow.as_ref())
    }
}

/// Whether a connector's check is still being read, so the page reads it again. A replaced one is
/// not: nothing more comes of it, and its cleanup may remove it.
fn checking(detail: &ImportBatchDetail) -> bool {
    detail.batch.connector_shadow.as_ref().is_some_and(|shadow| !shadow.superseded)
        && check_state(&detail.batch) == CheckState::Reading
}

/// The batch, when it is a connector's check, which nothing applies. A batch that cannot be read
/// here is left to the API, which refuses a write to a check as well.
async fn shadow_batch(caller: &crate::api::Caller<'_>, id: &str, offset: u64) -> Option<ImportBatchDetail> {
    caller.import_batch(id, offset).await.ok().filter(|detail| detail.batch.connector_shadow.is_some())
}

/// The check again, saying nothing in it can be applied (422).
async fn shadow_refused(
    req: &Req,
    viewer: &Viewer,
    caller: &crate::api::Caller<'_>,
    detail: ImportBatchDetail,
    offset: u64,
) -> HtmlResult {
    let lists = match lists(caller).await {
        Ok(lists) => lists,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let p: crate::text::Pilot = req.t();
    let upload = Upload { error: Some(p.imports_shadow_refused().to_owned()), ..Upload::default() };
    let here = batch_href(&detail.batch.batch_id, offset);
    let screen = ImportsScreen { detail: Some(detail), upload, offset, ..ImportsScreen::at(lists, here) };
    draw(req, viewer, &screen, false, StatusCode::UNPROCESSABLE_ENTITY)
}

/// The shown rows that Inventory says need the seller, in row order.
pub fn unresolved(detail: &ImportBatchDetail) -> Vec<&ImportRow> {
    detail.rows.iter().filter(|row| row.needs_seller).collect()
}

/// How many rows Commit would commit, when Inventory says the batch can commit.
pub fn commit_ready(detail: &ImportBatchDetail) -> Option<u64> {
    detail.can_commit.then_some(detail.commit_ready_count)
}

/// The job the address names: where its finished work goes, or what it says while it runs. A job
/// that is not the caller's (the API's 404) says nothing.
enum Followed {
    Nothing,
    Running(JobNotice),
    /// Done: its batch, if it made one, and the receipt of its write.
    Done(Option<String>, Option<String>),
}

/// Where a finished job's page goes: its batch, else the list, reading after its write.
fn finished(req: &Req, batch: Option<String>, after_write: Option<String>) -> HtmlResult {
    let place = Place { after_write, ..Place::default() };
    match batch {
        Some(batch) => req.redirect(&url::ImportBatch { batch: &batch, place }),
        None => req.redirect(&url::Imports { place }),
    }
}

async fn follow(caller: &crate::api::Caller<'_>, place: &Place) -> Result<Followed, ApiError> {
    let Some(id) = place.job() else { return Ok(Followed::Nothing) };
    let Some(job) = caller.import_job(id).await? else { return Ok(Followed::Nothing) };
    if job.status == "completed" {
        let batch = job.result.as_ref().and_then(|r| r.batch.as_ref()).map(|b| b.batch_id.clone());
        return Ok(Followed::Done(batch, job.receipt().map(|r| r.param())));
    }
    let message = job.error_message.clone().or_else(|| job.progress.message.clone());
    Ok(Followed::Running(JobNotice { failed: job.status == "failed", message }))
}

/// Whether what the API said leaves open what became of a write: no answer came, or a server's
/// error did.
fn unanswered(error: &ApiError) -> bool {
    !error.status().is_some_and(|status| status.is_client_error())
}

/// The job a write that got no answer started, when Inventory holds its attempt's result. None
/// says only that it holds none yet: the write may still be under way.
async fn started(caller: &crate::api::Caller<'_>, family: &str, target: &str, attempt: &str) -> Option<String> {
    match caller.attempt(attempt).await {
        Ok(kept) => kept
            .filter(|kept| kept.version == 1 && kept.family == family && kept.target_id == target)
            .and_then(|kept| kept.result["jobId"].as_str().map(str::to_owned)),
        Err(error) => {
            tracing::warn!("the check of an import's attempt failed: {error}");
            None
        }
    }
}

/// The page's two shared reads: the recent batches and the storage locations, each empty and
/// marked unavailable when it failed for now.
struct Lists {
    batches: Vec<ImportBatch>,
    locations: Vec<Location>,
    batches_unavailable: bool,
    locations_unavailable: bool,
}

async fn lists(caller: &crate::api::Caller<'_>) -> Result<Lists, ApiError> {
    let (batches, locations) = tokio::join!(caller.import_batches(), caller.import_locations());
    let (batches, batches_unavailable) = for_now(batches.map(|list| list.items))?;
    let (locations, locations_unavailable) = for_now(locations.map(|list| list.items))?;
    Ok(Lists { batches, locations, batches_unavailable, locations_unavailable })
}

/// A read the page can go without (`secondaryRead`): its items, or none and `true` when it failed
/// for now: no answer (marketplace's 504 after its 10-second deadline; the API client's timeout
/// is the same), a 408, a 429 or a 5xx. Any other failure, a refusal or an answer that is not the
/// expected JSON, is the page's.
fn for_now<T: Default>(read: Result<T, ApiError>) -> Result<(T, bool), ApiError> {
    let briefly = |error: &ApiError| match error {
        ApiError::Status { status, .. } => matches!(status.as_u16(), 408 | 429) || status.is_server_error(),
        ApiError::Transport(error) => !error.is_decode(),
    };
    match read {
        Ok(items) => Ok((items, false)),
        Err(error) if briefly(&error) => Ok((T::default(), true)),
        Err(error) => Err(error),
    }
}

fn draw(req: &Req, viewer: &Viewer, screen: &ImportsScreen, reads_again: bool, status: StatusCode) -> HtmlResult {
    let t: ImportsMsg = req.t();
    let head = html! {
        if reads_again {
            <ReadAgain after={std::time::Duration::from_secs(2)} />
        }
    };
    let view = html! { <views::ImportsPage req={req} t={t} p={req.t()} m={req.t()} screen={screen} /> };
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.route_inventory_import_marketplace()} head={head}>
            {view}
        </Layout>
    };
    if status == StatusCode::OK { req.screen(screen, page) } else { req.page_with_status(status, page) }
}

pub(crate) async fn list(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Imports>,
) -> HtmlResult {
    let place = route.place;
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let caller = config.platform.caller(&headers, config.proto, receipt.as_ref());
    let job = match follow(&caller, &place).await {
        Ok(Followed::Done(batch, after_write)) => return finished(&req, batch, after_write),
        Ok(Followed::Running(notice)) => Some(notice),
        Ok(Followed::Nothing) => None,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let lists = match lists(&caller).await {
        Ok(lists) => lists,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let running = job.as_ref().is_some_and(|j| !j.failed);
    let here = url::Imports { place }.href();
    let screen = ImportsScreen { job, ..ImportsScreen::at(lists, here) };
    draw(&req, &viewer, &screen, running, StatusCode::OK)
}

pub(crate) async fn batch(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ImportBatch<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let (id, place) = (route.batch, route.place);
    let receipt = Receipt::from_param(place.after_write.as_deref());
    let caller = config.platform.caller(&headers, config.proto, receipt.as_ref());
    let plain = config.platform.caller(&headers, config.proto, None);
    let job = match follow(&plain, &place).await {
        Ok(Followed::Done(batch, after_write)) => return finished(&req, batch, after_write),
        Ok(Followed::Running(notice)) => Some(notice),
        Ok(Followed::Nothing) => None,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let offset = place.offset();
    let (detail, lists) = tokio::join!(caller.import_batch(&id, offset), lists(&plain));
    let lists = match lists {
        Ok(lists) => lists,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let (detail, pending) = match detail {
        Ok(detail) => (Some(detail), false),
        // The batch's read has not caught up with the write the page follows: say so, read again.
        Err(error) if receipt.is_some() && error.catching_up() => (None, true),
        Err(error) if error.status() == Some(StatusCode::NOT_FOUND) => {
            return Err(corten::Error::new(error).with_status(StatusCode::NOT_FOUND));
        }
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    let running = job.as_ref().is_some_and(|j| !j.failed);
    let still_checking = detail.as_ref().is_some_and(checking);
    let fixing = match &detail {
        Some(detail) => fixing(&plain, detail, place.resolving(), &raw, None).await,
        None => None,
    };
    let listings_open = place.listings_open();
    let here = url::ImportBatch { batch: &id, place }.href();
    let screen = ImportsScreen { detail, pending, job, offset, fixing, listings_open, ..ImportsScreen::at(lists, here) };
    draw(&req, &viewer, &screen, running || pending || still_checking, StatusCode::OK)
}

pub(crate) async fn create(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    upload: corten::Upload<crate::items::Raw>,
) -> HtmlResult {
    let (t, p): (ImportsMsg, crate::text::Pilot) = (req.t(), req.t());
    let f = ImportFields::FIELDS;
    let caller = config.platform.caller(&headers, config.proto, None);
    let posted = match uploads::read(upload, LIMITS).await {
        Ok(posted) => posted,
        Err(corten::UploadError::TooLarge { .. }) => {
            let upload = Upload { error: Some(p.imports_too_large().to_owned()), ..Upload::default() };
            return refuse(&req, &viewer, &caller, upload, StatusCode::PAYLOAD_TOO_LARGE).await;
        }
        Err(other) => return Err(other.into()),
    };
    let raw = &posted.fields;
    let pick = |key: &str, allowed: &[&str]| {
        let value = first(raw, key);
        if allowed.contains(&value.as_str()) { value } else { allowed[0].to_owned() }
    };
    let mut sent = Upload {
        source_key: pick(f.source_key.as_str(), &SOURCES),
        quantity_mode: pick(f.quantity_mode.as_str(), &MODES),
        default_storage_location_id: first(raw, f.default_storage_location_id.as_str()).trim().to_owned(),
        csv_text: first(raw, f.csv_text.as_str()),
        error: None,
        ebay_conflict: false,
    };
    let attempt = first(raw, f.attempt.as_str());
    let file = posted.files.into_iter().find(|file| file.field == f.file.as_str() && !file.bytes.is_empty());
    // The file's text, as marketplace's `TextDecoder("utf-8", { fatal: true })` reads it, else the pasted rows.
    let (csv_text, filename) = match (&file, posted.over) {
        (_, Some(Over::FileTooLarge | Over::TooManyFiles)) => (None, None),
        (Some(file), None) => (std::str::from_utf8(&file.bytes).ok().map(str::to_owned), Some(file.filename.clone())),
        (None, None) => (Some(sent.csv_text.clone()), None),
    };
    let (too_large, garbled) =
        (matches!(posted.over, Some(Over::FileTooLarge)), file.is_some() && posted.over.is_none() && csv_text.is_none());
    let Some(csv_text) = csv_text.filter(|_| valid_attempt(&attempt)) else {
        let why = match (too_large, garbled) {
            (true, _) => p.imports_too_large(),
            (_, true) => t.api_csv_encoding(),
            _ => t.api_import_source_not_accepted(),
        };
        sent.error = Some(why.to_owned());
        return refuse(&req, &viewer, &caller, sent, StatusCode::UNPROCESSABLE_ENTITY).await;
    };
    let body = NewImport {
        csv_text,
        source_key: sent.source_key.clone(),
        quantity_mode: sent.quantity_mode.clone(),
        default_storage_location_id: Some(sent.default_storage_location_id.clone()).filter(|l| !l.is_empty()),
        source_filename: filename.filter(|n| !n.trim().is_empty()),
    };
    let job = match caller.create_import(&attempt, &body).await {
        Ok(job) => Ok(Some(job.job_id)),
        // Never sent again: the attempt says whether it was taken, else the seller looks first.
        Err(error) if unanswered(&error) => {
            tracing::warn!("no answer to an import's upload: {error}");
            Ok(started(&caller, "import-create", "draft", &attempt).await)
        }
        Err(error) => Err(error),
    };
    match job {
        Ok(Some(job)) => req.redirect(&url::Imports { place: Place { job_id: Some(job), ..Place::default() } }),
        Ok(None) => {
            let lists = match lists(&caller).await {
                Ok(lists) => lists,
                Err(error) => return read_failed(&req, Some(&viewer), error, None),
            };
            let here = url::Imports::default().href();
            let screen = ImportsScreen { unconfirmed: true, upload: sent, ..ImportsScreen::at(lists, here) };
            draw(&req, &viewer, &screen, false, StatusCode::CONFLICT)
        }
        Err(error) => match error.refusal() {
            Some(message) if error.status() != Some(StatusCode::FORBIDDEN) => {
                sent.error = Some(message.to_owned());
                sent.ebay_conflict = error.code() == Some("ebay_import_conflict");
                if sent.ebay_conflict && file.is_some() {
                    sent.csv_text.clear();
                }
                refuse(&req, &viewer, &caller, sent, StatusCode::UNPROCESSABLE_ENTITY).await
            }
            _ => read_failed(&req, Some(&viewer), error, None),
        },
    }
}

/// The page again with the upload form as it was sent and why it was refused.
async fn refuse(req: &Req, viewer: &Viewer, caller: &crate::api::Caller<'_>, upload: Upload, status: StatusCode) -> HtmlResult {
    let lists = match lists(caller).await {
        Ok(lists) => lists,
        Err(error) => return read_failed(req, Some(viewer), error, None),
    };
    let screen = ImportsScreen { upload, ..ImportsScreen::at(lists, url::Imports::default().href()) };
    draw(req, viewer, &screen, false, status)
}

pub(crate) async fn commit(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ImportCommit<'_>>,
    Form(input): Form<CommitFields>,
) -> HtmlResult {
    let id = route.batch;
    let caller = config.platform.caller(&headers, config.proto, None);
    if let Some(detail) = shadow_batch(&caller, &id, 0).await {
        return shadow_refused(&req, &viewer, &caller, detail, 0).await;
    }
    // A form without its key (sent before the page carried one) is refused before the API.
    let sent = if valid_attempt(attempt_text(&input.attempt)) {
        let attempt = attempt_text(&input.attempt);
        match caller.commit_import(&id, attempt).await {
            Ok(job) => Ok(Some(job.job_id)),
            Err(error) if unanswered(&error) => {
                tracing::warn!("no answer to importing a batch: {error}");
                Ok(started(&caller, "import-commit", &id, attempt).await)
            }
            Err(error) => Err(error),
        }
    } else {
        let p: crate::text::Pilot = req.t();
        Err(ApiError::Status { status: StatusCode::BAD_REQUEST, code: None, message: p.check_attempt().to_owned() })
    };
    match sent {
        Ok(Some(job)) => {
            let place = Place { job_id: Some(job), ..Place::default() };
            req.redirect(&url::ImportBatch { batch: &id, place })
        }
        Ok(None) => {
            let (detail, lists) = tokio::join!(caller.import_batch(&id, 0), lists(&caller));
            let (lists, detail) = match (lists, detail) {
                (Ok(lists), Ok(detail)) => (lists, detail),
                (Err(error), _) | (_, Err(error)) => {
                    let p: crate::text::Pilot = req.t();
                    return read_failed(&req, Some(&viewer), error, Some(p.imports_commit_unconfirmed_text()));
                }
            };
            let here = batch_href(&id, 0);
            let screen = ImportsScreen { detail: Some(detail), unconfirmed: true, ..ImportsScreen::at(lists, here) };
            draw(&req, &viewer, &screen, false, StatusCode::CONFLICT)
        }
        Err(error) => match error.refusal() {
            Some(message) if error.status() != Some(StatusCode::FORBIDDEN) => {
                let message = message.to_owned();
                let (detail, lists) = tokio::join!(caller.import_batch(&id, 0), lists(&caller));
                let (lists, detail) = match (lists, detail) {
                    (Ok(lists), Ok(detail)) => (lists, detail),
                    (Err(error), _) | (_, Err(error)) => {
                        return read_failed(&req, Some(&viewer), error, None);
                    }
                };
                let upload = Upload { error: Some(message), ..Upload::default() };
                let screen = ImportsScreen { detail: Some(detail), upload, ..ImportsScreen::at(lists, batch_href(&id, 0)) };
                draw(&req, &viewer, &screen, false, StatusCode::UNPROCESSABLE_ENTITY)
            }
            _ => read_failed(&req, Some(&viewer), error, None),
        },
    }
}

/// Apply a row's fix (`resolve-row`): the batch at the next row that needs the seller, or with the
/// drawer closed once none is left. The picker's steps (Find,
/// Choose, Change, Update options) are GETs of the batch page, so only Apply posts here. A fix
/// without its item, every option it needs and a location, or one the API refuses, is the drawer
/// again with why (422).
pub(crate) async fn resolve(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::ImportResolve<'_>>,
    Form(raw): Form<Raw>,
) -> HtmlResult {
    let (id, row_id) = (route.batch, route.row);
    let f = FixFields::FIELDS;
    let offset = first(&raw, f.offset.as_str()).parse().unwrap_or(0);
    let caller = config.platform.caller(&headers, config.proto, None);
    if let Some(detail) = shadow_batch(&caller, &id, offset).await {
        return shadow_refused(&req, &viewer, &caller, detail, offset).await;
    }
    let catalog = listing_new::catalog(&caller, &Draft::read(&raw)).await;
    let location = first(&raw, f.storage_location_id.as_str());
    let attempt = first(&raw, f.attempt.as_str());
    let fix = catalog.ready().filter(|_| !location.is_empty()).map(|(item, picks)| RowFix {
        catalog_item_id: item.catalog_item_id.clone(),
        selected_options: item.product_schema.as_ref().map(|s| listing_new::entries(s, picks)).unwrap_or_default(),
        storage_location_id: location.clone(),
        expected_row_version: first(&raw, f.expected_row_version.as_str()),
        expected_row_fingerprint: first(&raw, f.expected_row_fingerprint.as_str()),
    });
    let p: crate::text::Pilot = req.t();
    let refused = match fix {
        // A form without its key (drawn before the drawer carried one) is refused before the API.
        Some(_) if !valid_attempt(&attempt) => Some(p.check_attempt().to_owned()),
        Some(fix) => match caller.resolve_import_row(&id, &row_id, &attempt, &fix).await {
            Ok(resolution) => {
                let next = resolution.next_needs_seller_row_id;
                let place = Place { offset: (offset > 0).then(|| offset.to_string()), resolve_row_id: next, ..Place::default() };
                return req.redirect(&url::ImportBatch { batch: &id, place });
            }
            Err(error) => match error.refusal() {
                Some(message) if error.status() != Some(StatusCode::FORBIDDEN) => Some(message.to_owned()),
                _ => return read_failed(&req, Some(&viewer), error, None),
            },
        },
        // The picker says so beside the item.
        None if catalog.inactive() => None,
        None => Some(p.listing_new_choose_options().to_owned()),
    };
    let (detail, lists) = tokio::join!(caller.import_batch(&id, offset), lists(&caller));
    let (lists, detail) = match (lists, detail) {
        (Ok(lists), Ok(detail)) => (lists, detail),
        (Err(error), _) | (_, Err(error)) => return read_failed(&req, Some(&viewer), error, None),
    };
    let fixing = fixing(&caller, &detail, Some(&row_id), &raw, refused).await;
    let here = resolve_href(&id, offset, Some(&row_id));
    let screen = ImportsScreen { detail: Some(detail), offset, fixing, ..ImportsScreen::at(lists, here) };
    draw(&req, &viewer, &screen, false, StatusCode::UNPROCESSABLE_ENTITY)
}

/// The native template, as the API sends it.
pub(crate) async fn template(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> corten::Result<Relay> {
    csv(&req, &viewer, &config, &headers, "templates").await
}

/// The account's inventory as CSV, as the API sends it.
pub(crate) async fn export(
    req: Req,
    Caller(Seller(viewer)): Caller<Seller>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> corten::Result<Relay> {
    csv(&req, &viewer, &config, &headers, "exports").await
}

/// The API's CSV passed on with its type and file name, nothing else of its headers.
async fn csv(_req: &Req, _viewer: &Viewer, config: &Shared, headers: &HeaderMap, which: &str) -> corten::Result<Relay> {
    let caller = config.platform.caller(headers, config.proto, None);
    let res = caller.import_csv(which).await.map_err(|error| {
        let status = match error.status() {
            Some(StatusCode::FORBIDDEN | StatusCode::UNAUTHORIZED) => StatusCode::FORBIDDEN,
            _ => StatusCode::BAD_GATEWAY,
        };
        corten::Error::new(error).with_status(status)
    })?;
    let mut kept = HeaderMap::new();
    for name in [header::CONTENT_TYPE, header::CONTENT_DISPOSITION] {
        if let Some(value) =
            res.headers().get(name.as_str()).and_then(|v| corten::http::HeaderValue::from_bytes(v.as_bytes()).ok())
        {
            kept.insert(name, value);
        }
    }
    let bytes = res.bytes().await.map_err(|error| corten::Error::new(error).with_status(StatusCode::BAD_GATEWAY))?;
    Ok(Relay::new(StatusCode::OK, kept, Body::from(bytes)))
}
